import { describe, expect, it } from 'vitest'
import { admissionOf, edgeProxies } from '../gate/admission.ts'

const caddy = new Set(['172.21.0.4'])

describe("the gate in front of web's pages", () => {
  it('lets the edge proxy through with its X-Forwarded-For, the container itself through without one, and refuses anyone else', () => {
    expect(admissionOf('172.21.0.4', caddy)).toBe('proxy')
    expect(admissionOf('::ffff:172.21.0.4', caddy)).toBe('proxy')
    expect(admissionOf('127.0.0.1', caddy)).toBe('local')
    expect(admissionOf('::1', caddy)).toBe('local')
    expect(admissionOf('172.21.0.9', caddy)).toBe('refused')
    expect(admissionOf('10.88.17.1', caddy)).toBe('refused')
    expect(admissionOf(undefined, caddy)).toBe('refused')
  })

  it("looks the proxy's address up again only after a while, and trusts nobody while the lookup fails", async () => {
    const answers = [['172.21.0.4'], ['172.21.0.7']]
    let lookups = 0
    const proxies = edgeProxies('edge-caddy', 60_000, () => {
      lookups += 1
      return Promise.resolve(answers.shift() ?? [])
    })
    const failing = edgeProxies('edge-caddy', 0, () => Promise.reject(new Error('no such host')))

    expect(await proxies()).toEqual(new Set(['172.21.0.4']))
    expect(await proxies()).toEqual(new Set(['172.21.0.4']))
    expect(lookups).toBe(1)
    expect(await failing()).toEqual(new Set())
  })
})
