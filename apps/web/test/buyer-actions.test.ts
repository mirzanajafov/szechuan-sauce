import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { sessionCookie } from '../src/server/session-cookie.ts'
import { answerJson, fakeApi } from './fake-api.ts'

interface StoredCookie {
  name: string
  value: string
}

const { jar, visitor } = vi.hoisted(() => ({ jar: new Map<string, StoredCookie>(), visitor: new Headers({ 'x-forwarded-for': '203.0.113.9' }) }))

vi.mock('next/headers', () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => jar.get(name),
      has: (name: string) => jar.has(name),
      set: (cookie: StoredCookie) => {
        jar.set(cookie.name, cookie)
      },
      delete: (name: string) => {
        jar.delete(name)
      },
    }),
  headers: () => Promise.resolve(visitor),
}))

beforeEach(() => {
  jar.clear()
})

async function actionsAgainst(status: number, body: unknown) {
  const api = await fakeApi((_, response) => {
    answerJson(response, status, body)
  })
  vi.stubEnv('API_URL', api.url.href)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  vi.resetModules()
  return { api, actions: await import('../src/app/buyer-actions.ts') }
}

const holding = () => jar.set('session', sessionCookie('session-token'))

describe("the buyer's server actions", () => {
  it("make the account with the visitor's address, store its token in the cookie with its attributes, and hand the page nothing of it", async () => {
    const { api, actions } = await actionsAgainst(201, { accountId: 'a1', token: 'session-token' })

    const answer = await actions.joinAsBuyer()

    expect(answer).toEqual({ outcome: 'joined' })
    expect(JSON.stringify(answer)).not.toContain('session-token')
    expect(jar.get('session')).toEqual(sessionCookie('session-token'))
    expect(api.received).toMatchObject([{ url: '/sessions', headers: { 'x-forwarded-for': '203.0.113.9' } }])
  })

  it('set no cookie when the account limit refuses the sign-up', async () => {
    const { actions } = await actionsAgainst(429, { outcome: 'rate_limited', retryAfterMs: 1_800_000 })

    expect(await actions.joinAsBuyer()).toEqual({ outcome: 'rate_limited', retryAfterMs: 1_800_000 })
    expect(jar.has('session')).toBe(false)
  })

  it('reuse the account the browser already holds, without asking the API', async () => {
    const { api, actions } = await actionsAgainst(201, { accountId: 'a2', token: 'another-token' })
    holding()

    expect(await actions.joinAsBuyer()).toEqual({ outcome: 'joined' })
    expect(api.received).toEqual([])
    expect(jar.get('session')?.value).toBe('session-token')
  })

  it('drop the cookie when the API no longer takes its session', async () => {
    const { actions } = await actionsAgainst(401, { message: 'the session was revoked' })
    holding()

    expect(await actions.buy(7, 'buy-key-1', undefined)).toEqual({ outcome: 'signed_out' })
    expect(jar.has('session')).toBe(false)
  })

  it('answer signed out without a session, and ask the API nothing', async () => {
    const { api, actions } = await actionsAgainst(201, { outcome: 'held' })

    expect(await actions.buy(7, 'buy-key-1', undefined)).toEqual({ outcome: 'signed_out' })
    expect(api.received).toEqual([])
  })

  it('refuse a bad argument before anything reaches the API', async () => {
    const { api, actions } = await actionsAgainst(201, { outcome: 'held' })
    holding()

    await expect(actions.buy('7', 'buy-key-1', undefined)).rejects.toThrow(/drop id/)
    await expect(actions.pay('../drops/7', 'pay-key-1')).rejects.toThrow(/reservation id/)
    await expect(actions.checkLine(7, 'ticket\nwith-a-newline')).rejects.toThrow(/ticket/)
    await expect(actions.buy(7, 'buy-key-1', 'admission with spaces')).rejects.toThrow(/admission/)
    expect(api.received).toEqual([])
  })
})
