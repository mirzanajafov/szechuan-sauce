import type { PurchaseAnswer } from '@szechuan/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { now } from '../src/clock.ts'
import type { Random } from '../src/random.ts'
import { retryable, retryAt } from '../src/retries.ts'

const longest: Random = { next: () => 1, between: (_, max) => max, chance: () => true, lognormal: (median) => median }
const shortest: Random = { next: () => 0, between: (min) => min, chance: () => false, lognormal: (median) => median }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('retrying a request', () => {
  it('backs off up to twice as long after each failure, and never more than 8 s', () => {
    expect([1, 2, 3, 4, 5, 6].map((failures) => retryAt(longest, failures) - now())).toEqual([500, 1000, 2000, 4000, 8000, 8000])
  })

  it('waits at least as long as the answer asked', () => {
    expect(retryAt(longest, 1, 1000) - now()).toBe(1000)
    expect(retryAt(longest, 3, 1000) - now()).toBe(2000)
  })

  it('spreads the backoff from no wait at all, so buyers who failed together come back apart', () => {
    expect(retryAt(shortest, 5) - now()).toBe(0)
    expect(retryAt(shortest, 5, 1000) - now()).toBe(1000)
  })

  it('is what a buyer does with busy, rate-limited and unreadable answers, and with nothing else', () => {
    const answers: (PurchaseAnswer | undefined)[] = [
      undefined,
      { outcome: 'busy', retryAfterMs: 1000 },
      { outcome: 'rate_limited', retryAfterMs: 1000 },
      { outcome: 'sold_out', final: false },
      { outcome: 'not_started', startsAt: '2026-11-03T00:00:00Z' },
    ]

    expect(answers.map(retryable)).toEqual([true, true, true, false, false])
  })
})
