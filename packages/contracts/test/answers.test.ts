import { describe, expect, it } from 'vitest'
import { cancelAnswer, createdSession, isFinalNo, joinAnswer, payAnswer, purchaseAnswer, waitAnswer } from '../src/index.ts'
import { aReservationView } from './builders.ts'

const reservation = aReservationView()

describe('reading the answers', () => {
  it.each([
    [{ outcome: 'held', reservation }],
    [{ outcome: 'already_reserved', reservation }],
    [{ outcome: 'sold_out', final: false }],
    [{ outcome: 'ended' }],
    [{ outcome: 'not_started', startsAt: '2026-10-28T12:00:00.000Z' }],
    [{ outcome: 'queued', requestId: '17' }],
    [{ outcome: 'not_admitted' }],
    [{ outcome: 'busy', retryAfterMs: 1000 }],
  ])('reads the purchase answer %j as it was sent', (body) => {
    expect(purchaseAnswer(body)).toEqual(body)
  })

  it.each([
    ['a reservation in a state that does not exist', { outcome: 'held', reservation: { ...reservation, status: 'toString' } }],
    ['a deadline that is not a time', { outcome: 'held', reservation: { ...reservation, expiresAt: 'soon' } }],
    ['a start that is not a time', { outcome: 'not_started', startsAt: 'soon' }],
    ['a sold out without final', { outcome: 'sold_out' }],
    ['an outcome nobody sends', { outcome: 'maybe' }],
    ['a body that is not an object', 'Bad Gateway'],
  ])('refuses %s, which the buyer treats like no answer', (_, body) => {
    expect(purchaseAnswer(body)).toBeUndefined()
  })

  it('reads the pay answers, with the order they name', () => {
    expect(payAnswer({ outcome: 'confirmed', reservation: { ...reservation, status: 'confirmed', confirmedAt: '2026-10-28T12:00:05.000Z' } })).toMatchObject({
      outcome: 'confirmed',
      reservation: { status: 'confirmed' },
    })
    expect(payAnswer({ outcome: 'payment_failed' })).toEqual({ outcome: 'payment_failed' })
    expect(payAnswer({ outcome: 'too_late' })).toBeUndefined()
  })

  it("reads a join the address's cap refused, and one the account's rate refused with the time to wait, which a refusal without that time isn't", () => {
    expect(joinAnswer({ outcome: 'capped' })).toEqual({ outcome: 'capped' })
    expect(joinAnswer({ outcome: 'rate_limited', retryAfterMs: 42_000 })).toEqual({ outcome: 'rate_limited', retryAfterMs: 42_000 })
    expect(joinAnswer({ outcome: 'rate_limited' })).toBeUndefined()
  })
})

describe('reading the answers a buyer gets in the demo', () => {
  it('reads a cancel, a new session and a wait, and refuses anything else', () => {
    expect(cancelAnswer({ outcome: 'cancelled', reservation })).toEqual({ outcome: 'cancelled', reservation })
    expect(cancelAnswer({ outcome: 'already_ended', reservation })).toEqual({ outcome: 'already_ended', reservation })
    expect(cancelAnswer({ outcome: 'cancelled' })).toBeUndefined()
    expect(createdSession({ accountId: 'a1', token: 't1' })).toEqual({ accountId: 'a1', token: 't1' })
    expect(createdSession({ accountId: 'a1' })).toBeUndefined()
    expect(waitAnswer({ outcome: 'rate_limited', retryAfterMs: 1200 })).toEqual({ outcome: 'rate_limited', retryAfterMs: 1200 })
    expect(waitAnswer({ outcome: 'busy', retryAfterMs: 1000 })).toEqual({ outcome: 'busy', retryAfterMs: 1000 })
    expect(waitAnswer({ outcome: 'sold_out', final: true })).toBeUndefined()
  })
})

describe('a final no', () => {
  it('is an ended drop or a sold-out that says it is final, and nothing else', () => {
    expect(isFinalNo({ outcome: 'ended' })).toBe(true)
    expect(isFinalNo({ outcome: 'sold_out', final: true })).toBe(true)
    expect(isFinalNo({ outcome: 'sold_out', final: false })).toBe(false)
    expect(isFinalNo({ outcome: 'held', reservation })).toBe(false)
    expect(isFinalNo({ outcome: 'queued', requestId: '7' })).toBe(false)
    expect(isFinalNo(undefined)).toBe(false)
  })
})
