import type { ServerResponse } from 'node:http'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ApiClient } from '../src/server/api-client.ts'
import { readView, startDemoDrop } from '../src/server/demo-api.ts'
import { visitorAddress } from '../src/server/visitor-address.ts'
import { aCurrent, aDrop } from './builders.ts'
import { answerJson, fakeApi, until } from './fake-api.ts'

function aClient(url: URL, connections?: number): ApiClient {
  const client = new ApiClient(url, connections)
  onTestFinished(() => client.close())
  return client
}

const busy = { outcome: 'busy', retryAfterMs: 1000 }

describe("the visitor's address", () => {
  const from = (forwardedFor?: string) => visitorAddress(new Headers(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }))

  it('is the rightmost X-Forwarded-For entry, the one the edge wrote, and never a forged one to its left', () => {
    expect(from('203.0.113.9')).toBe('203.0.113.9')
    expect(from('10.0.0.1, 203.0.113.9')).toBe('203.0.113.9')
    expect(from('1.2.3.4,2001:db8::7')).toBe('2001:db8::7')
  })

  it('is missing without the header or with an entry that is not an address, so none is sent on', () => {
    expect(from()).toBeUndefined()
    expect(from('')).toBeUndefined()
    expect(from('203.0.113.9, unknown')).toBeUndefined()
    expect(from('203.0.113.9, 203.0.113.9:443')).toBeUndefined()
  })
})

describe("the web app's client to the API", () => {
  it("passes the API's status and body through, and sends the visitor's address as the only X-Forwarded-For entry", async () => {
    const api = await fakeApi((_, response) => {
      answerJson(response, 429, { outcome: 'rate_limited', retryAfterMs: 1000 })
    })

    const answer = await aClient(api.url).send('POST', '/demo/drops', { address: '198.51.100.7', body: { approach: 'update', room: false } })

    expect(answer).toEqual({ status: 429, body: { outcome: 'rate_limited', retryAfterMs: 1000 } })
    expect(api.received).toMatchObject([
      {
        method: 'POST',
        url: '/demo/drops',
        headers: { 'x-forwarded-for': '198.51.100.7', 'content-type': 'application/json' },
        body: '{"approach":"update","room":false}',
      },
    ])
  })

  it('sends no X-Forwarded-For when it has no address for the visitor', async () => {
    const api = await fakeApi((_, response) => {
      answerJson(response, 404, { message: 'no demo drop has started yet' })
    })

    await aClient(api.url).send('GET', '/demo/drops/current')

    expect(api.received[0]?.headers).not.toHaveProperty('x-forwarded-for')
  })

  it("answers the API's own 503 when the API can't be reached, so a page handles one set of answers", async () => {
    expect(await aClient(new URL('http://127.0.0.1:1')).send('GET', '/demo/drops/current')).toEqual({ status: 503, body: busy })
  })

  it('keeps no more connections to the API than its pool (256 in production), so a burst waits in the client and not in the API', async () => {
    const pool = 8
    const held: ServerResponse[] = []
    let holding = true
    const api = await fakeApi((_, response) => {
      if (holding) held.push(response)
      else answerJson(response, 200, { status: 'ok' })
    })
    const client = aClient(api.url, pool)

    const answers = Promise.all(Array.from({ length: pool + 4 }, () => client.send('GET', '/health')))
    await until('the first requests to arrive', () => held.length === pool)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(held).toHaveLength(pool)
    holding = false
    for (const response of held) answerJson(response, 200, { status: 'ok' })

    expect((await answers).every(({ status }) => status === 200)).toBe(true)
    expect(api.connections).toBe(pool)
  })
})

describe("the web app's calls to the demo API", () => {
  it('reads no drop yet from a 404, the drop from a 200, and the API as unavailable from anything else', async () => {
    const current = aCurrent()
    const answers = [
      { status: 404, body: { message: 'no demo drop has started yet' } },
      { status: 200, body: current },
      { status: 503, body: busy },
    ]
    const api = await fakeApi((_, response) => {
      const next = answers.shift()
      if (next) answerJson(response, next.status, next.body)
    })
    const client = aClient(api.url)

    expect(await readView(client)).toEqual({ state: 'none' })
    expect(await readView(client)).toEqual({ state: 'drop', current })
    expect(await readView(client)).toEqual({ state: 'unavailable' })
  })

  it("calls a current drop it can't read unavailable, and says so in the log", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    onTestFinished(() => {
      logged.mockRestore()
    })
    const api = await fakeApi((_, response) => {
      answerJson(response, 200, { ...aCurrent(), live: { held: -1 } })
    })

    expect(await readView(aClient(api.url))).toEqual({ state: 'unavailable' })
    expect(logged).toHaveBeenCalledOnce()
  })

  it("starts a drop with the visitor's address and hands back the API's answer", async () => {
    const drop = aDrop({ status: 'scheduled' })
    const api = await fakeApi((_, response) => {
      answerJson(response, 201, { outcome: 'started', drop })
    })

    const answer = await startDemoDrop(aClient(api.url), '203.0.113.9', { approach: 'naive', room: true })

    expect(answer).toEqual({ outcome: 'started', drop })
    expect(api.received).toMatchObject([{ headers: { 'x-forwarded-for': '203.0.113.9' }, body: '{"approach":"naive","room":true}' }])
  })

  it('fails loudly on a start answer it does not know', async () => {
    const api = await fakeApi((_, response) => {
      answerJson(response, 400, { message: 'a demo drop needs an approach' })
    })

    await expect(startDemoDrop(aClient(api.url), undefined, { approach: 'update', room: false })).rejects.toThrow(/answered a demo start with 400/)
  })
})
