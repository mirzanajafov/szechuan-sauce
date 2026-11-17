import { describe, expect, it } from 'vitest'
import { OrderKeys } from '../src/room/order-keys.ts'

const orderKeys = new OrderKeys(Buffer.alloc(32, 3))
const startsAt = Date.parse('2026-11-17T12:00:00.000Z')
const accounts = Array.from({ length: 50 }, (_, index) => `account-${String(index).padStart(2, '0')}`)

describe('an order key', () => {
  it('is a lottery draw in [0, 1) before the start, fixed per account and drop, so joining again draws nothing better', () => {
    const before = orderKeys.keyOf(7, 'account-01', startsAt, startsAt - 60_000)
    expect(before).toBeGreaterThanOrEqual(0)
    expect(before).toBeLessThan(1)
    expect(orderKeys.keyOf(7, 'account-01', startsAt, startsAt - 1)).toBe(before)
    expect(orderKeys.keyOf(8, 'account-01', startsAt, startsAt - 1)).not.toBe(before)
    expect(new OrderKeys(Buffer.alloc(32, 4)).keyOf(7, 'account-01', startsAt, startsAt - 1)).not.toBe(before)
  })

  it('puts every join after the start behind every join before it, and later seconds behind earlier ones', () => {
    const fraction = orderKeys.lotteryFraction(7, 'account-01')
    expect(orderKeys.keyOf(7, 'account-01', startsAt, startsAt)).toBe(1 + fraction)
    expect(orderKeys.keyOf(7, 'account-01', startsAt, startsAt + 999)).toBe(1 + fraction)
    expect(orderKeys.keyOf(7, 'account-01', startsAt, startsAt + 1000)).toBe(2 + fraction)
    const lastBefore = Math.max(...accounts.map((account) => orderKeys.keyOf(7, account, startsAt, startsAt - 1)))
    const firstAfter = Math.min(...accounts.map((account) => orderKeys.keyOf(7, account, startsAt, startsAt)))
    const firstInTheNextSecond = Math.min(...accounts.map((account) => orderKeys.keyOf(7, account, startsAt, startsAt + 1000)))
    const lastInTheFirstSecond = Math.max(...accounts.map((account) => orderKeys.keyOf(7, account, startsAt, startsAt + 999)))
    expect(lastBefore).toBeLessThan(firstAfter)
    expect(lastInTheFirstSecond).toBeLessThan(firstInTheNextSecond)
  })

  it('orders two accounts that join in the same second by their lottery fractions, not by their ids', () => {
    const byKey = accounts.toSorted((a, b) => orderKeys.keyOf(7, a, startsAt, startsAt + 4200) - orderKeys.keyOf(7, b, startsAt, startsAt + 4700))
    const byFraction = accounts.toSorted((a, b) => orderKeys.lotteryFraction(7, a) - orderKeys.lotteryFraction(7, b))
    expect(byKey).toEqual(byFraction)
    expect(byKey).not.toEqual(accounts)
    expect(new Set(accounts.map((account) => orderKeys.keyOf(7, account, startsAt, startsAt + 4200))).size).toBe(accounts.length)
  })
})
