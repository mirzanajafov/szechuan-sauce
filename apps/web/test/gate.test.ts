import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import { admissionOf, proxiesOf } from '../gate/admission.ts'
import { forward } from '../gate/forward.ts'
import { fakeApi, listening } from './fake-api.ts'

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

  it("reads the proxy's addresses by its name, and trusts nobody when the name doesn't resolve", async () => {
    expect(await proxiesOf('edge-caddy', () => Promise.resolve(['::ffff:172.21.0.4']))).toEqual(new Set(['172.21.0.4']))
    expect(await proxiesOf('edge-caddy', () => Promise.reject(new Error('no such host')))).toEqual(new Set())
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
