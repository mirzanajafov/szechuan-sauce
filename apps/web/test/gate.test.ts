import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { EdgeProxy } from '../gate/admission.ts'
import { forward } from '../gate/forward.ts'
import { fakeApi } from './fake-api.ts'
import { listening } from './listening.ts'

const aLookup = () => vi.fn<(host: string) => Promise<string[]>>()

const failed = (code: string) => Object.assign(new Error(`getaddrinfo ${code} edge-caddy`), { code })

describe("the gate in front of web's pages", () => {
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
    const edge = new EdgeProxy('edge-caddy', aLookup().mockRejectedValue(new Error('no such host')))
    await edge.lookUp()
    expect(await edge.admissionOf('172.21.0.4')).toBe('refused')
  })

  it('keeps the addresses it last found when a lookup fails for now, so one failed lookup turns no visitor away', async () => {
    const resolve = aLookup().mockResolvedValueOnce(['172.21.0.4']).mockRejectedValue(failed('EAI_AGAIN'))
    const edge = new EdgeProxy('edge-caddy', resolve)
    await edge.lookUp()
    await edge.lookUp()
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(await edge.admissionOf('172.21.0.4')).toBe('proxy')
  })

  it("forgets the proxy's addresses once its name no longer exists, so whoever takes its old address is refused", async () => {
    const edge = new EdgeProxy('edge-caddy', aLookup().mockResolvedValueOnce(['172.21.0.4']).mockRejectedValue(failed('ENOTFOUND')))
    await edge.lookUp()
    await edge.lookUp()
    expect(await edge.admissionOf('172.21.0.4')).toBe('refused')
  })

  it('looks the name up again before it refuses a peer, so a proxy recreated with a new address gets through at once', async () => {
    const edge = new EdgeProxy('edge-caddy', aLookup().mockResolvedValueOnce(['172.21.0.4']).mockResolvedValue(['172.21.0.7']))
    await edge.lookUp()
    expect(await edge.admissionOf('172.21.0.7')).toBe('proxy')
    expect(await edge.admissionOf('172.21.0.4')).toBe('refused')
  })

  it('makes strangers who arrive together share one lookup', async () => {
    const resolve = aLookup().mockImplementation(async () => {
      await delay(20)
      return ['172.21.0.4']
    })
    const edge = new EdgeProxy('edge-caddy', resolve)
    await edge.lookUp()
    const admissions = await Promise.all(['172.21.0.9', '172.21.0.10', '172.21.0.11'].map((peer) => edge.admissionOf(peer)))
    expect(admissions).toEqual(['refused', 'refused', 'refused'])
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it("cuts the visitor's answer off when Next dies in the middle of its body, rather than leaving it open or letting it look complete", async () => {
    const next = await fakeApi((_, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.write('the first half', () => {
        response.destroy()
      })
    })
    const gate = await listening(
      createServer((incoming, outgoing) => {
        forward(incoming, outgoing, incoming.headers, Number(next.url.port))
      }),
    )
    const answer = await fetch(gate)
    expect(answer.status).toBe(200)
    await expect(answer.text()).rejects.toThrow('terminated')
  })
})
