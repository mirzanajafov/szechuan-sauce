import { once } from 'node:events'
import { Agent, type ClientRequest, createServer, type IncomingMessage, request } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { type Admission, EdgeProxy, type Resolve } from '../gate/admission.ts'
import { forward } from '../gate/forward.ts'
import { type Admit, gate } from '../gate/gate.ts'
import { fakeApi, until } from './fake-api.ts'
import { listening } from './listening.ts'

const aLookup = () => vi.fn<Resolve>()

const failed = (code: string) => Object.assign(new Error(`getaddrinfo ${code} edge-caddy`), { code })

const hopByHop = {
  connection: 'keep-alive, x-hop',
  'x-hop': '1',
  'keep-alive': 'timeout=99',
  'proxy-connection': 'keep-alive',
  upgrade: 'h2c',
  trailer: 'x-check',
}

const smuggled = 'GET /smuggled HTTP/1.1\r\nHost: next\r\nX-Forwarded-For: 6.6.6.6\r\n\r\n'

function forwardingTo(port: number): Promise<URL> {
  return listening(
    createServer((incoming, outgoing) => {
      forward(incoming, outgoing, incoming.headers, port)
    }),
  )
}

function answerOf(visitor: ClientRequest): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    visitor.on('response', resolve)
    visitor.on('error', reject)
  })
}

async function halfABodyThenAnother(forwarding: URL): Promise<{ first: number | undefined; second: number | undefined; reused: boolean }> {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  onTestFinished(() => {
    agent.destroy()
  })
  const visitor = request(forwarding, {
    agent,
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(1024 * 1024) },
  })
  const answered = answerOf(visitor)
  visitor.write(Buffer.alloc(512 * 1024))
  const answer = await answered
  answer.resume()
  visitor.end(Buffer.alloc(512 * 1024))
  await once(visitor, 'close')
  const again = request(forwarding, { agent })
  const answeredAgain = answerOf(again)
  again.end()
  return { first: answer.statusCode, second: (await answeredAgain).statusCode, reused: again.reusedSocket }
}

describe("the gate's trust in the edge proxy", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(0)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('lets the edge proxy through, the container itself through on loopback, and refuses anyone else', async () => {
    const edge = new EdgeProxy('edge-caddy', aLookup().mockResolvedValue(['::ffff:172.21.0.4']))
    await edge.lookUp()
    expect(await edge.admissionOf('172.21.0.4')).toBe('proxy')
    expect(await edge.admissionOf('::ffff:172.21.0.4')).toBe('proxy')
    expect(await edge.admissionOf('127.0.0.1')).toBe('local')
    expect(await edge.admissionOf('::1')).toBe('local')
    expect(await edge.admissionOf('172.21.0.9')).toBe('refused')
    expect(await edge.admissionOf('10.88.17.1')).toBe('refused')
    expect(await edge.admissionOf(undefined)).toBe('refused')
  })

  it("trusts nobody until the proxy's name resolves", async () => {
    const edge = new EdgeProxy('edge-caddy', aLookup().mockRejectedValue(failed('ENOTFOUND')))
    await edge.lookUp()
    expect(await edge.admissionOf('172.21.0.4')).toBe('refused')
  })

  it('keeps the addresses it last found while lookups fail for now, but only for 30 s after the lookup that found them', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const edge = new EdgeProxy('edge-caddy', aLookup().mockResolvedValueOnce(['172.21.0.4']).mockRejectedValue(failed('EAI_AGAIN')))
    await edge.lookUp()
    vi.setSystemTime(29_999)
    await edge.lookUp()
    expect(await edge.admissionOf('172.21.0.4')).toBe('proxy')
    vi.setSystemTime(30_000)
    expect(await edge.admissionOf('172.21.0.4')).toBe('refused')
  })

  it("forgets the proxy's addresses once its name no longer exists, so whoever takes its old address is refused", async () => {
    const edge = new EdgeProxy('edge-caddy', aLookup().mockResolvedValueOnce(['172.21.0.4']).mockRejectedValue(failed('ENOTFOUND')))
    await edge.lookUp()
    await edge.lookUp()
    expect(await edge.admissionOf('172.21.0.4')).toBe('refused')
  })

  it("looks the name up again before it refuses a peer it doesn't know, unless a lookup is out or started less than a second ago", async () => {
    const edge = new EdgeProxy('edge-caddy', aLookup().mockResolvedValueOnce(['172.21.0.4']).mockResolvedValue(['172.21.0.7']))
    await edge.lookUp()
    vi.setSystemTime(1000)
    expect(await edge.admissionOf('172.21.0.7')).toBe('proxy')
    expect(await edge.admissionOf('172.21.0.4')).toBe('refused')
  })

  it('looks the name up for strangers at most once a second, and refuses the others at once from what it knows', async () => {
    const resolve = aLookup().mockResolvedValue(['172.21.0.4'])
    const edge = new EdgeProxy('edge-caddy', resolve)
    await edge.lookUp()
    vi.setSystemTime(999)
    expect(await edge.admissionOf('172.21.0.9')).toBe('refused')
    expect(resolve).toHaveBeenCalledOnce()
    vi.setSystemTime(1000)
    expect(await edge.admissionOf('172.21.0.9')).toBe('refused')
    expect(await edge.admissionOf('172.21.0.10')).toBe('refused')
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it('refuses a stranger at once while a lookup that started before it arrived is still out, rather than waiting for its old answer', async () => {
    const polled = Promise.withResolvers<string[]>()
    const resolve = aLookup().mockReturnValueOnce(polled.promise).mockResolvedValue(['172.21.0.7'])
    const edge = new EdgeProxy('edge-caddy', resolve)
    const polling = edge.lookUp()
    vi.setSystemTime(1000)
    expect(await edge.admissionOf('172.21.0.7')).toBe('refused')
    polled.resolve(['172.21.0.4'])
    await polling
    expect(await edge.admissionOf('172.21.0.7')).toBe('proxy')
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it('warns with the host and the code when lookups start failing for now, once rather than on every poll, and never for a name that is gone', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const edge = new EdgeProxy(
      'edge-caddy',
      aLookup()
        .mockRejectedValueOnce(failed('EAI_AGAIN'))
        .mockRejectedValueOnce(failed('EAI_AGAIN'))
        .mockResolvedValueOnce(['172.21.0.4'])
        .mockRejectedValueOnce(failed('EAI_AGAIN'))
        .mockRejectedValue(failed('ENOTFOUND')),
    )
    for (let poll = 0; poll < 5; poll += 1) await edge.lookUp()
    expect(warned.mock.calls).toEqual([['looking up edge-caddy failed with EAI_AGAIN'], ['looking up edge-caddy failed with EAI_AGAIN']])
  })
})

describe('the gate forwarding to Next', () => {
  it("cuts the visitor's answer off when Next dies in the middle of its body, rather than leaving it open or letting it look complete", async () => {
    const next = await fakeApi((_, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.write('the first half', () => {
        response.destroy()
      })
    })
    const forwarding = await forwardingTo(Number(next.url.port))
    const answer = await fetch(forwarding)
    expect(answer.status).toBe(200)
    await expect(answer.text()).rejects.toThrow('terminated')
  })

  it('answers 502 when Next drops the connection, even to a visitor that has sent only half of a large body, and still reads that connection for its next request', async () => {
    const next = createServer()
    next.on('connection', (socket) => {
      socket.destroy()
    })
    const forwarding = await forwardingTo(Number((await listening(next)).port))
    expect(await halfABodyThenAnother(forwarding)).toEqual({ first: 502, second: 502, reused: true })
  })

  it('reads the rest of a body Next answered without reading it, so the connection still serves its next request', async () => {
    const next = createServer((_, response) => {
      response.end()
    })
    const forwarding = await forwardingTo(Number((await listening(next)).port))
    expect(await halfABodyThenAnother(forwarding)).toEqual({ first: 200, second: 200, reused: true })
  })

  it("drops the visitor's hop-by-hop headers, and the ones its Connection names, before Next sees the request", async () => {
    const next = await fakeApi((_, response) => {
      response.end()
    })
    const visitor = request(await forwardingTo(Number(next.url.port)), {
      method: 'POST',
      headers: { ...hopByHop, te: 'trailers', 'proxy-authorization': 'Basic eA==', 'x-end-to-end': '1' },
    })
    const answered = answerOf(visitor)
    visitor.write('first ')
    visitor.end('second')
    await answered
    const [received] = next.received
    expect(received?.body).toBe('first second')
    expect(received?.headers['x-end-to-end']).toBe('1')
    const dropped = ['x-hop', 'keep-alive', 'te', 'trailer', 'proxy-connection', 'proxy-authorization', 'upgrade']
    expect(dropped.filter((name) => received?.headers[name] !== undefined)).toEqual([])
  })

  it.each([
    { arrived: 'chunked', framing: { 'transfer-encoding': 'chunked' } },
    { arrived: 'with a length its Connection names', framing: { connection: 'content-length', 'content-length': String(smuggled.length) } },
  ])(
    "keeps a DELETE's body framed on its way to Next when it came $arrived, so a body that reads as a request can't become a second one",
    async ({ framing }) => {
      const next = await fakeApi((_, response) => {
        response.end()
      })
      const visitor = request(await forwardingTo(Number(next.url.port)), { method: 'DELETE', headers: framing })
      const answered = answerOf(visitor)
      visitor.end(smuggled)
      await answered
      expect(next.received.map(({ method, url, body }) => ({ method, url, body }))).toEqual([{ method: 'DELETE', url: '/', body: smuggled }])
    },
  )

  it("drops Next's hop-by-hop headers, and the ones its Connection names, before the visitor sees the answer", async () => {
    const next = await fakeApi((_, response) => {
      response.writeHead(200, { ...hopByHop, 'proxy-authenticate': 'Basic', 'x-end-to-end': '1' })
      response.end('the answer')
    })
    const answer = await fetch(await forwardingTo(Number(next.url.port)))
    expect(await answer.text()).toBe('the answer')
    expect(answer.headers.get('x-end-to-end')).toBe('1')
    expect(answer.headers.get('keep-alive')).not.toBe('timeout=99')
    const dropped = ['x-hop', 'trailer', 'upgrade', 'proxy-connection', 'proxy-authenticate']
    expect(dropped.filter((name) => answer.headers.has(name))).toEqual([])
  })
})

describe('the gate', () => {
  it('answers 502 and stays up when forwarding throws, rather than leave a rejection that ends the process', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    onTestFinished(() => {
      logged.mockRestore()
    })
    const atGate = await listening(createServer(gate(vi.fn<Admit>().mockResolvedValue('local'), 70_000)))
    expect((await fetch(atGate)).status).toBe(502)
    expect((await fetch(atGate)).status).toBe(502)
    expect(logged).toHaveBeenCalledTimes(2)
  })

  it('forwards nothing for a visitor who left while the gate waited on its admission', async () => {
    const next = await fakeApi((_, response) => {
      response.end()
    })
    const admission = Promise.withResolvers<Admission>()
    const admit = vi.fn<Admit>().mockReturnValueOnce(admission.promise).mockResolvedValue('local')
    const listener = gate(admit, Number(next.url.port))
    let closed = 0
    const atGate = await listening(
      createServer((incoming, outgoing) => {
        outgoing.on('close', () => {
          closed += 1
        })
        listener(incoming, outgoing)
      }),
    )
    const leaving = request(atGate)
    leaving.on('error', () => undefined)
    leaving.end()
    await until('the gate to wait on the admission', () => admit.mock.calls.length === 1)
    leaving.destroy()
    await until('the gate to see the visitor leave', () => closed === 1)
    admission.resolve('local')
    expect((await fetch(atGate)).status).toBe(200)
    expect(next.connections).toBe(1)
  })
})
