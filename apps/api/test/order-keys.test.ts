import { describe, expect, it } from 'vitest'
import { OrderKeys } from '../src/room/order-keys.ts'

const orderKeys = new OrderKeys(Buffer.alloc(32, 3), 'lottery')
const startsAt = Date.parse('2026-11-17T12:00:00.000Z')
const opensAt = startsAt - 60_000
const drop = { id: 7, opensAt: new Date(opensAt), startsAt: new Date(startsAt) }
const accounts = Array.from({ length: 50 }, (_, index) => `account-${String(index).padStart(2, '0')}`)

describe('an order key', () => {
  it('is a lottery draw in [0, 1) before the start, fixed per account and drop, so joining again draws nothing better', () => {
    const before = orderKeys.keyOf(drop, 'account-01', opensAt)
    expect(before).toBeGreaterThanOrEqual(0)
    expect(before).toBeLessThan(1)
    expect(orderKeys.keyOf(drop, 'account-01', startsAt - 1)).toBe(before)
    expect(orderKeys.keyOf({ ...drop, id: 8 }, 'account-01', startsAt - 1)).not.toBe(before)
    expect(new OrderKeys(Buffer.alloc(32, 4), 'lottery').keyOf(drop, 'account-01', startsAt - 1)).not.toBe(before)
  })

  it('puts every join after the start behind every join before it, and later seconds behind earlier ones', () => {
    const fraction = orderKeys.lotteryFraction(7, 'account-01')
    expect(orderKeys.keyOf(drop, 'account-01', startsAt)).toBe(1 + fraction)
    expect(orderKeys.keyOf(drop, 'account-01', startsAt + 999)).toBe(1 + fraction)
    expect(orderKeys.keyOf(drop, 'account-01', startsAt + 1000)).toBe(2 + fraction)
    const lastBefore = Math.max(...accounts.map((account) => orderKeys.keyOf(drop, account, startsAt - 1)))
    const firstAfter = Math.min(...accounts.map((account) => orderKeys.keyOf(drop, account, startsAt)))
    const firstInTheNextSecond = Math.min(...accounts.map((account) => orderKeys.keyOf(drop, account, startsAt + 1000)))
    const lastInTheFirstSecond = Math.max(...accounts.map((account) => orderKeys.keyOf(drop, account, startsAt + 999)))
    expect(lastBefore).toBeLessThan(firstAfter)
    expect(lastInTheFirstSecond).toBeLessThan(firstInTheNextSecond)
  })

  it('orders two accounts that join in the same second by their lottery fractions, not by their ids', () => {
    const byKey = accounts.toSorted((a, b) => orderKeys.keyOf(drop, a, startsAt + 4200) - orderKeys.keyOf(drop, b, startsAt + 4700))
    const byFraction = accounts.toSorted((a, b) => orderKeys.lotteryFraction(7, a) - orderKeys.lotteryFraction(7, b))
    expect(byKey).toEqual(byFraction)
    expect(byKey).not.toEqual(accounts)
    expect(new Set(accounts.map((account) => orderKeys.keyOf(drop, account, startsAt + 4200))).size).toBe(accounts.length)
  })
})

describe('an order key in arrival order, the alternative E4 measures the lottery against', () => {
  const arrival = new OrderKeys(Buffer.alloc(32, 3), 'arrival')

  it('puts joins before the start in the order they arrived, whoever the account, from 0 at the opening to under 1 at the start', () => {
    const keys = accounts.toReversed().map((account, index) => arrival.keyOf(drop, account, opensAt + index * 1000))
    expect(keys).toEqual(keys.toSorted((a, b) => a - b))
    expect(new Set(keys).size).toBe(keys.length)
    expect(arrival.keyOf(drop, 'account-01', opensAt)).toBe(0)
    expect(arrival.keyOf(drop, 'account-01', opensAt + 30_000)).toBe(0.5)
    expect(arrival.keyOf(drop, 'account-01', startsAt - 1)).toBeLessThan(1)
    expect(arrival.keyOf(drop, 'account-01', opensAt + 30_000)).toBe(arrival.keyOf(drop, 'account-49', opensAt + 30_000))
  })

  it('keeps every join after the start exactly where the lottery puts it, so only the order before the start differs', () => {
    for (const offset of [0, 999, 1000, 4200, 59_000]) {
      for (const account of accounts) expect(arrival.keyOf(drop, account, startsAt + offset)).toBe(orderKeys.keyOf(drop, account, startsAt + offset))
    }
    expect(arrival.keyOf(drop, 'account-01', startsAt - 1)).toBeLessThan(Math.min(...accounts.map((account) => arrival.keyOf(drop, account, startsAt))))
  })
})
