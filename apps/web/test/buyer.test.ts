import type { ReservationView } from '@szechuan/contracts'
import { describe, expect, it, onTestFinished } from 'vitest'
import { holdIsOver } from '../src/app/hold.ts'
import { ApiClient } from '../src/server/api-client.ts'
import { idempotencyKeyOf, idOf, requestIdOf, reservationIdOf, solutionOf, tokenOf } from '../src/server/buyer-arguments.ts'
import { buy, cancel, checkLine, checkPurchase, joinLine, pay, signUp, takeChallenge } from '../src/server/buyer-api.ts'
import { sessionCookie } from '../src/server/session-cookie.ts'
import { aDrop } from './builders.ts'
import { answerJson, fakeApi } from './fake-api.ts'

const reservation = {
  id: '0f1e2d3c-4b5a-4968-8776-655443322110',
  status: 'held',
  idempotencyKey: 'buy-key-1',
  expiresAt: '2026-11-19T10:00:25.000Z',
  confirmedAt: null,
}
const buyer = { token: 'session-token', address: '203.0.113.9' }

function aClient(url: URL): ApiClient {
  const client = new ApiClient(url)
  onTestFinished(() => client.close())
  return client
}

async function anApi(status: number, body: unknown) {
  const api = await fakeApi((_, response) => {
    answerJson(response, status, body)
  })
  return { api, client: aClient(api.url) }
}

describe("the buyer's session cookie", () => {
  it('is HttpOnly, Secure, SameSite=Strict for the whole site, and lives a day', () => {
    expect(sessionCookie('session-token')).toEqual({
      name: 'session',
      value: 'session-token',
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      path: '/',
      maxAge: 86_400,
    })
  })
})

describe('signing up a buyer', () => {
  it("sends the visitor's address, so the account limit counts it, and hands the token over only to be stored", async () => {
    const { api, client } = await anApi(201, { accountId: 'a1', token: 'session-token' })

    expect(await signUp(client, '203.0.113.9')).toEqual({ outcome: 'created', token: 'session-token' })
    expect(api.received).toMatchObject([{ method: 'POST', url: '/sessions', headers: { 'x-forwarded-for': '203.0.113.9' } }])
    expect(api.received[0]?.headers).not.toHaveProperty('authorization')
  })

  it("passes the account limit's wait through, and fails loudly on an answer it does not know", async () => {
    const limited = await anApi(429, { outcome: 'rate_limited', retryAfterMs: 1_800_000 })
    expect(await signUp(limited.client, '203.0.113.9')).toEqual({ outcome: 'rate_limited', retryAfterMs: 1_800_000 })

    const broken = await anApi(500, { message: 'Internal server error' })
    await expect(signUp(broken.client, undefined)).rejects.toThrow(/answered a sign-up with 500/)
  })
})

describe("a buyer's calls to the API", () => {
  it("sends the session as Authorization and the visitor's address on every call, with the headers each one needs", async () => {
    const answers = [
      { status: 201, body: { challenge: 'c1', difficulty: 4, expiresAt: '2026-11-19T10:01:00.000Z' } },
      { status: 201, body: { outcome: 'joined', ticket: 't1' } },
      { status: 200, body: { outcome: 'waiting', ahead: 12, retryAfterMs: 1500 } },
      { status: 201, body: { outcome: 'held', reservation } },
      { status: 202, body: { outcome: 'queued', requestId: '17' } },
      { status: 200, body: { outcome: 'confirmed', reservation: { ...reservation, status: 'confirmed', confirmedAt: '2026-11-19T10:00:20.000Z' } } },
      { status: 200, body: { outcome: 'cancelled', reservation: { ...reservation, status: 'cancelled' } } },
    ]
    const api = await fakeApi((_, response) => {
      const next = answers.shift()
      if (next) answerJson(response, next.status, next.body)
    })
    const client = aClient(api.url)

    expect(await takeChallenge(client, buyer, 7)).toMatchObject({ outcome: 'issued', challenge: { challenge: 'c1' } })
    expect(await joinLine(client, buyer, 7, 'c1', [1, 2, 3, 4, 5, 6, 7, 8])).toEqual({ outcome: 'joined', ticket: 't1' })
    expect(await checkLine(client, buyer, 7, 't1')).toEqual({ outcome: 'waiting', ahead: 12, retryAfterMs: 1500 })
    expect(await buy(client, buyer, 7, 'buy-key-1', 'admission-1')).toEqual({ outcome: 'held', reservation })
    expect(await checkPurchase(client, buyer, 17)).toEqual({ outcome: 'queued', requestId: '17' })
    expect(await pay(client, buyer, reservation.id, 'pay-key-1')).toMatchObject({ outcome: 'confirmed' })
    expect(await cancel(client, buyer, reservation.id)).toMatchObject({ outcome: 'cancelled' })

    const authorized = { authorization: 'Bearer session-token', 'x-forwarded-for': '203.0.113.9' }
    expect(api.received).toMatchObject([
      { method: 'POST', url: '/drops/7/room/challenge', headers: authorized },
      { method: 'POST', url: '/drops/7/room/join', headers: authorized, body: '{"challenge":"c1","solution":[1,2,3,4,5,6,7,8]}' },
      { method: 'GET', url: '/drops/7/room/status', headers: { ...authorized, ticket: 't1' } },
      { method: 'POST', url: '/drops/7/purchase', headers: { ...authorized, 'idempotency-key': 'buy-key-1', admission: 'admission-1' } },
      { method: 'GET', url: '/purchase-requests/17', headers: authorized },
      { method: 'POST', url: `/reservations/${reservation.id}/pay`, headers: { ...authorized, 'idempotency-key': 'pay-key-1' } },
      { method: 'POST', url: `/reservations/${reservation.id}/cancel`, headers: authorized },
    ])
  })

  it('sends a purchase retried with the same key under that key, and no admission on a drop without the room', async () => {
    const { api, client } = await anApi(200, { outcome: 'replay', reservation })

    await buy(client, buyer, 7, 'buy-key-1', undefined)
    await buy(client, buyer, 7, 'buy-key-1', undefined)

    expect(api.received.map(({ headers }) => headers['idempotency-key'])).toEqual(['buy-key-1', 'buy-key-1'])
    expect(api.received[0]?.headers).not.toHaveProperty('admission')
  })

  it('passes a sold out in the line through with whether it is final, and the time to ask again when it is not', async () => {
    const forNow = await anApi(409, { outcome: 'sold_out', final: false, ahead: 40, retryAfterMs: 4000 })
    expect(await checkLine(forNow.client, buyer, 7, 't1')).toEqual({ outcome: 'sold_out', final: false, ahead: 40, retryAfterMs: 4000 })

    const final = await anApi(409, { outcome: 'sold_out', final: true })
    expect(await checkLine(final.client, buyer, 7, 't1')).toEqual({ outcome: 'sold_out', final: true })
  })

  it('reads a refused session as signed out, and a closed room as closed', async () => {
    const revoked = await anApi(401, { message: 'the session was revoked' })
    expect(await buy(revoked.client, buyer, 7, 'buy-key-1', undefined)).toEqual({ outcome: 'signed_out' })
    expect(await takeChallenge(revoked.client, buyer, 7)).toEqual({ outcome: 'signed_out' })

    const closed = await anApi(409, { message: 'drop 7 has ended, so it admits nobody' })
    expect(await takeChallenge(closed.client, buyer, 7)).toEqual({ outcome: 'closed' })
  })
})

describe("the buyer's arguments, checked before anything reaches the API", () => {
  it('takes what the page sends', () => {
    expect(idOf(7, 'drop id')).toBe(7)
    expect(tokenOf('t1', 'ticket')).toBe('t1')
    expect(solutionOf([0, 1, 2, 3, 4, 5, 6, 2 ** 32 - 1])).toEqual([0, 1, 2, 3, 4, 5, 6, 2 ** 32 - 1])
    expect(reservationIdOf(reservation.id)).toBe(reservation.id)
    expect(idempotencyKeyOf('0f1e2d3c-4b5a')).toBe('0f1e2d3c-4b5a')
    expect(requestIdOf('17')).toBe(17)
  })

  it.each([
    ['a drop id that is not a positive integer', () => idOf('7', 'drop id')],
    ['a negative drop id', () => idOf(-1, 'drop id')],
    ['an empty ticket', () => tokenOf('', 'ticket')],
    ['a ticket of 3,000 characters', () => tokenOf('t'.repeat(3000), 'ticket')],
    ['a ticket with a line break, which would end its header', () => tokenOf('t1\r\nx-injected: 1', 'ticket')],
    ['a ticket with a space', () => tokenOf('t1 t2', 'ticket')],
    ['a solution of seven counters', () => solutionOf([1, 2, 3, 4, 5, 6, 7])],
    ['a counter past 32 bits', () => solutionOf([1, 2, 3, 4, 5, 6, 7, 2 ** 32])],
    ['a reservation id that is not a UUID', () => reservationIdOf('../drops/7')],
    ['an idempotency key shorter than 8', () => idempotencyKeyOf('short')],
    ['an idempotency key with a space', () => idempotencyKeyOf('buy key 1')],
    ['a request id with a path in it', () => requestIdOf('17/../1')],
  ])('refuses %s', (_, read) => {
    expect(read).toThrow(/the page sent a .* the server does not take/)
  })
})

describe('a hold on the buyer panel', () => {
  const held: ReservationView = { ...reservation, status: 'held' }
  const expiresAt = Date.parse(held.expiresAt)

  it('shows the hold as run out once its timer reaches zero', () => {
    expect(holdIsOver(held, aDrop(), expiresAt - 1)).toBe(false)
    expect(holdIsOver(held, aDrop(), expiresAt)).toBe(true)
  })

  it('shows the hold as run out once the drop has settled, whatever the clock says', () => {
    expect(holdIsOver(held, aDrop({ status: 'settled' }), expiresAt - 60_000)).toBe(true)
    expect(holdIsOver(held, aDrop({ status: 'settled' }), undefined)).toBe(true)
  })

  it('keeps a hold payable after the drop ends, until its own time runs out', () => {
    expect(holdIsOver(held, aDrop({ status: 'ended' }), expiresAt - 1000)).toBe(false)
    expect(holdIsOver(held, aDrop({ status: 'ended' }), expiresAt)).toBe(true)
  })

  it("keeps showing the hold before the page's clock has started", () => {
    expect(holdIsOver(held, aDrop(), undefined)).toBe(false)
  })
})
