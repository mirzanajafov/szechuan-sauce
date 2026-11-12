import { setTimeout as sleep } from 'node:timers/promises'
import { errors } from 'undici'
import { describe, expect, it, onTestFinished } from 'vitest'
import { now } from '../src/clock.ts'
import { type Answered, type Exchange, failsInstance, ProxyLayer } from '../src/proxy.ts'
import { reply, startServer } from './server.ts'

const probe: Exchange = { method: 'GET', path: '/', headers: {} }
const ignoreLate = (): void => undefined

async function anInstance(port = 0) {
  const asked: string[] = []
  const healthAnswers: number[] = []
  let down = false
  let breaking = 0
  const server = await startServer((request, response) => {
    const path = request.url ?? ''
    asked.push(path)
    if (path === '/health') {
      healthAnswers.push(down ? 503 : 200)
      reply(response, down ? 503 : 200, { ok: !down })
    } else if (down) request.socket.destroy()
    else if (breaking > 0) {
      breaking -= 1
      request.socket.destroy()
    } else reply(response, 200, { ok: true })
  }, port)
  onTestFinished(() => server.close())
  return {
    origin: server.origin,
    asked,
    healthAnswers,
    sent: () => asked.filter((path) => path !== '/health'),
    checks: () => asked.filter((path) => path === '/health').length,
    goDown: () => (down = true),
    comeBack: () => (down = false),
    breakNext: () => (breaking = 1),
  }
}

async function aClosedOrigin(): Promise<string> {
  const closed = await startServer(() => undefined)
  await closed.close()
  return closed.origin
}

const portOf = (origin: string) => Number(new URL(origin).port)
const numbered = (index: number): Exchange => ({ method: 'GET', path: `/${String(index)}`, headers: {} })

async function sendInTurn(proxy: ProxyLayer, count: number, from = 0): Promise<void> {
  for (let index = from; index < from + count; index += 1) await proxy.send(numbered(index), now() + 5000, ignoreLate)
}

async function slowServer(delayMs: number) {
  const server = await startServer((_, response) => {
    setTimeout(() => {
      reply(response, 200, { ok: true })
    }, delayMs)
  })
  onTestFinished(() => server.close())
  return server
}

describe('the proxy layer', () => {
  it('keeps a request waiting in its queue while every connection is busy, and reports the wait', async () => {
    const server = await slowServer(200)
    const proxy = new ProxyLayer([server.origin], 1)
    onTestFinished(() => proxy.close())
    const sentAt = now()

    const [first, second] = await Promise.all([proxy.send(probe, sentAt + 5000, ignoreLate), proxy.send(probe, sentAt + 5000, ignoreLate)])

    expect(first.kind).toBe('answered')
    expect(second.kind).toBe('answered')
    if (second.kind !== 'answered') return
    expect(second.leftQueueAt - sentAt).toBeGreaterThanOrEqual(150)
  })

  it('drops a request whose buyer gave up while it was still queued, as a proxy drops one whose client left', async () => {
    const server = await slowServer(500)
    const proxy = new ProxyLayer([server.origin], 1)
    onTestFinished(() => proxy.close())
    const sentAt = now()

    const [, queued] = await Promise.all([proxy.send(probe, sentAt + 5000, ignoreLate), proxy.send(probe, sentAt + 100, ignoreLate)])

    expect(queued.kind).toBe('dropped')
  })

  it('lets a request already sent finish after its buyer gave up, and hands over its late answer', async () => {
    const server = await slowServer(300)
    const proxy = new ProxyLayer([server.origin], 4)
    onTestFinished(() => proxy.close())
    let late: Answered | undefined

    const delivery = await proxy.send(probe, now() + 50, (answer) => (late = answer))
    await sleep(500)

    expect(delivery.kind).toBe('timed_out')
    expect(late).toMatchObject({ kind: 'answered', status: 200, body: { ok: true } })
  })

  it('hands over a late answer before it closes, so nothing it was still waiting for goes unrecorded', async () => {
    const server = await slowServer(300)
    const proxy = new ProxyLayer([server.origin], 4)
    let late: Answered | undefined

    await proxy.send(probe, now() + 50, (answer) => (late = answer))
    await proxy.close()

    expect(late).toMatchObject({ kind: 'answered', status: 200 })
  })

  it.each([
    [
      'refuses connections',
      async () => {
        const closed = await startServer(() => undefined)
        await closed.close()
        return closed.origin
      },
    ],
    ['has left the network, so its name no longer resolves', () => Promise.resolve('http://gone.invalid:3150')],
  ])('tries the next instance when one %s', async (_, unreachable) => {
    const open = await slowServer(0)
    const proxy = new ProxyLayer([await unreachable(), open.origin], 4)
    onTestFinished(() => proxy.close())

    const delivery = await proxy.send(probe, now() + 5000, ignoreLate)

    expect(delivery).toMatchObject({ kind: 'answered', status: 200 })
  })

  it('sends each request to the instances in turn when none fails, and asks none of them for its health, so a run without failures sends what it sent before', async () => {
    const instances = [await anInstance(), await anInstance(), await anInstance()]
    const proxy = new ProxyLayer(
      instances.map(({ origin }) => origin),
      4,
    )
    onTestFinished(() => proxy.close())

    await sendInTurn(proxy, 9)
    await sleep(600)

    expect(instances.map(({ asked }) => asked)).toEqual([
      ['/0', '/3', '/6'],
      ['/1', '/4', '/7'],
      ['/2', '/5', '/8'],
    ])
    expect(proxy.balancer).toEqual(instances.map(({ origin }) => ({ origin, failures: 0, checks: 0, markedOut: 0 })))
  })

  it('keeps an instance out of turn for 500 ms after a request to it breaks, even when its first health check passes', async () => {
    const [breaking, healthy] = [await anInstance(), await anInstance()]
    const proxy = new ProxyLayer([breaking.origin, healthy.origin], 4)
    onTestFinished(() => proxy.close())
    breaking.breakNext()

    expect((await proxy.send(numbered(0), now() + 5000, ignoreLate)).kind).toBe('failed')
    await sendInTurn(proxy, 2, 1)
    await sleep(600)
    await sendInTurn(proxy, 2, 3)

    expect(breaking.sent()).toEqual(['/0', '/4'])
    expect(breaking.healthAnswers[0]).toBe(200)
    expect(healthy.sent()).toEqual(['/1', '/2', '/3'])
  })

  it('keeps an instance out of turn after a request to it breaks, asks it for its health every 500 ms while it fails, and gives it its turns again once a check passes', async () => {
    const [failing, healthy] = [await anInstance(), await anInstance()]
    const proxy = new ProxyLayer([failing.origin, healthy.origin], 4)
    onTestFinished(() => proxy.close())
    failing.goDown()

    expect((await proxy.send(numbered(0), now() + 5000, ignoreLate)).kind).toBe('failed')
    await sendInTurn(proxy, 4, 1)
    await sleep(1150)
    const checksWhileDown = failing.checks()
    failing.comeBack()
    await sleep(1100)
    const checksAfterRecovery = failing.checks()
    await sendInTurn(proxy, 2, 5)
    await sleep(600)

    expect(failing.sent()).toEqual(['/0', '/6'])
    expect(healthy.sent()).toEqual(['/1', '/2', '/3', '/4', '/5'])
    expect(checksWhileDown).toBeGreaterThanOrEqual(2)
    expect(failing.healthAnswers.slice(0, checksWhileDown)).toEqual(Array.from({ length: checksWhileDown }, () => 503))
    expect(failing.healthAnswers.at(-1)).toBe(200)
    expect(failing.checks()).toBe(checksAfterRecovery)
    expect(proxy.balancer).toEqual([
      { origin: failing.origin, failures: 1, checks: failing.checks(), markedOut: 1 },
      { origin: healthy.origin, failures: 0, checks: 0, markedOut: 0 },
    ])
  })

  it('keeps an instance out once its 500 ms are over when it fails again after a pass and its new check hangs, so an old pass never puts a dead instance back', async () => {
    const asked: string[] = []
    let dark = false
    const flaky = await startServer((request, response) => {
      asked.push(request.url ?? '')
      if (request.url !== '/health') request.socket.destroy()
      else if (!dark) reply(response, 200, { ok: true })
    })
    onTestFinished(() => flaky.close())
    const healthy = await anInstance()
    const proxy = new ProxyLayer([flaky.origin, healthy.origin], 4)
    onTestFinished(() => proxy.close())

    expect((await proxy.send(numbered(0), now() + 5000, ignoreLate)).kind).toBe('failed')
    await sleep(600)
    dark = true
    await sendInTurn(proxy, 2, 1)
    await sleep(520)
    await sendInTurn(proxy, 2, 3)

    expect(asked.filter((path) => path !== '/health')).toEqual(['/0', '/2'])
    expect(healthy.sent()).toEqual(['/1', '/3', '/4'])
    expect(proxy.balancer[0]).toMatchObject({ failures: 2, markedOut: 2 })
  })

  it("doesn't count a pass from a check sent before the instance's latest failure", async () => {
    const asked: string[] = []
    let checks = 0
    const failing = await startServer((request, response) => {
      asked.push(request.url ?? '')
      if (request.url === '/health') {
        checks += 1
        if (checks === 1)
          setTimeout(() => {
            reply(response, 200, { ok: true })
          }, 200)
      } else if (request.url === '/0') setTimeout(() => request.socket.destroy(), 100)
      else request.socket.destroy()
    })
    onTestFinished(() => failing.close())
    const healthy = await anInstance()
    const proxy = new ProxyLayer([failing.origin, healthy.origin], 4)
    onTestFinished(() => proxy.close())

    await Promise.all([0, 1, 2].map((index) => proxy.send(numbered(index), now() + 5000, ignoreLate)))
    await sleep(700)
    await sendInTurn(proxy, 2, 3)

    expect(asked.filter((path) => path !== '/health')).toEqual(['/0', '/2'])
    expect(healthy.sent()).toEqual(['/1', '/3', '/4'])
  })

  it('counts a failure right after an instance is back in turn as a new mark-out, and checks it at once', async () => {
    const [instance, healthy] = [await anInstance(), await anInstance()]
    const proxy = new ProxyLayer([instance.origin, healthy.origin], 4)
    onTestFinished(() => proxy.close())
    instance.goDown()

    expect((await proxy.send(numbered(0), now() + 5000, ignoreLate)).kind).toBe('failed')
    await sleep(250)
    instance.comeBack()
    await sleep(400)
    const checksBefore = instance.checks()
    instance.breakNext()
    await sendInTurn(proxy, 2, 1)
    await sleep(60)

    expect(instance.sent()).toEqual(['/0', '/2'])
    expect(proxy.balancer[0]).toMatchObject({ failures: 2, markedOut: 2 })
    expect(instance.checks()).toBe(checksBefore + 1)
  })

  it('counts a refused connection as a failure, and asks the instance for its health until it serves again', async () => {
    const refusing = await aClosedOrigin()
    const healthy = await anInstance()
    const proxy = new ProxyLayer([refusing, healthy.origin], 4)
    onTestFinished(() => proxy.close())

    expect(await proxy.send(numbered(0), now() + 5000, ignoreLate)).toMatchObject({ kind: 'answered', status: 200 })
    const back = await anInstance(portOf(refusing))
    await sleep(600)
    await sendInTurn(proxy, 2, 1)

    expect(back.asked).toEqual(['/health', '/2'])
    expect(healthy.sent()).toEqual(['/0', '/1'])
  })

  it('fails a request at once when every instance is out of turn, as Caddy does with no upstream available, and leaves the retry to the buyer', async () => {
    const [first, second] = [await aClosedOrigin(), await aClosedOrigin()]
    const proxy = new ProxyLayer([first, second], 4)
    onTestFinished(() => proxy.close())

    expect((await proxy.send(numbered(0), now() + 5000, ignoreLate)).kind).toBe('failed')
    const back = await anInstance(portOf(second))

    expect(await proxy.send(numbered(1), now() + 5000, ignoreLate)).toMatchObject({ kind: 'failed', leftQueueAt: null })
    expect(back.sent()).toEqual([])
  })

  it('moves the requests waiting for a connection to an instance on to the next one in turn the moment that instance fails, and counts it out once however many of its requests break', async () => {
    const asked: string[] = []
    const failing = await startServer((request) => {
      asked.push(request.url ?? '')
      if (request.url === '/0' || request.url === '/2') setTimeout(() => request.socket.destroy(), 300)
      else request.socket.destroy()
    })
    onTestFinished(() => failing.close())
    const healthy = await anInstance()
    const proxy = new ProxyLayer([failing.origin, healthy.origin], 2)
    onTestFinished(() => proxy.close())

    const deliveries = await Promise.all([0, 1, 2, 3, 4].map((index) => proxy.send(numbered(index), now() + 5000, ignoreLate)))

    expect([deliveries[0]?.kind, deliveries[2]?.kind]).toEqual(['failed', 'failed'])
    expect(deliveries[4]).toMatchObject({ kind: 'answered', status: 200 })
    expect(asked.filter((path) => path !== '/health')).toEqual(['/0', '/2'])
    expect(healthy.sent()).toEqual(['/1', '/3', '/4'])
    expect(proxy.balancer[0]).toMatchObject({ failures: 2, markedOut: 1 })
  })

  it('puts a request moved off a failed instance into the next line by when it was sent, ahead of requests that queued there after it', async () => {
    const failing = await startServer((request) => {
      if (request.url === '/0') setTimeout(() => request.socket.destroy(), 300)
      else request.socket.destroy()
    })
    onTestFinished(() => failing.close())
    const servedOrder: string[] = []
    const busy = await startServer((request, response) => {
      servedOrder.push(request.url ?? '')
      setTimeout(
        () => {
          reply(response, 200, { ok: true })
        },
        request.url === '/1' ? 600 : 0,
      )
    })
    onTestFinished(() => busy.close())
    const proxy = new ProxyLayer([failing.origin, busy.origin], 1)
    onTestFinished(() => proxy.close())

    const early = [0, 1, 2].map((index) => proxy.send(numbered(index), now() + 5000, ignoreLate))
    await sleep(100)
    const late = proxy.send(numbered(3), now() + 5000, ignoreLate)
    await Promise.all([...early, late])

    expect(servedOrder.filter((path) => path !== '/health')).toEqual(['/1', '/2', '/3'])
  })

  it('counts against an instance only a connection that could not be opened or that broke, never a slow answer, an abort or a bad request', () => {
    const coded = (code: string) => Object.assign(new Error(code), { code })

    expect(
      [coded('ECONNREFUSED'), coded('EHOSTUNREACH'), new errors.ConnectTimeoutError(), coded('ECONNRESET'), new errors.SocketError('other side closed')].map(
        (error) => failsInstance(error),
      ),
    ).toEqual([true, true, true, true, true])
    expect(
      [
        new errors.HeadersTimeoutError(),
        new errors.BodyTimeoutError(),
        new errors.RequestAbortedError(),
        new DOMException('aborted', 'AbortError'),
        new errors.InvalidArgumentError('no path'),
      ].map((error) => failsInstance(error)),
    ).toEqual([false, false, false, false, false])
  })

  it('leaves an instance in turn when it answers with an error status, which is an answer and not a failure', async () => {
    const asked: string[] = []
    const erring = await startServer((request, response) => {
      asked.push(request.url ?? '')
      reply(response, 503, { error: 'unavailable' })
    })
    onTestFinished(() => erring.close())
    const healthy = await anInstance()
    const proxy = new ProxyLayer([erring.origin, healthy.origin], 4)
    onTestFinished(() => proxy.close())

    await sendInTurn(proxy, 4)
    await sleep(600)

    expect(asked).toEqual(['/0', '/2'])
  })

  it('answers a connection that breaks mid-request as failed, which the buyer treats as a 502', async () => {
    const server = await startServer((request) => {
      request.socket.destroy()
    })
    onTestFinished(() => server.close())
    const proxy = new ProxyLayer([server.origin], 4)
    onTestFinished(() => proxy.close())

    expect((await proxy.send(probe, now() + 5000, ignoreLate)).kind).toBe('failed')
  })
})
