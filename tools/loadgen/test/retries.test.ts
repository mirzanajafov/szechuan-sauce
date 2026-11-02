import { describe, expect, it } from 'vitest'
import { now } from '../src/clock.ts'
import type { Random } from '../src/random.ts'
import { retryAt } from '../src/retries.ts'

const longest: Random = { next: () => 1, between: (_, max) => max, chance: () => true, lognormal: (median) => median }

function waitOf(failures: number, retryAfterMs?: number): number {
  const asked = now()
  return Math.round(retryAt(longest, failures, retryAfterMs) - asked)
}

describe('retrying a request', () => {
  it('backs off up to twice as long after each failure, and never more than 8 s', () => {
    expect([1, 2, 3, 4, 5, 6].map((failures) => waitOf(failures))).toEqual([500, 1000, 2000, 4000, 8000, 8000])
  })

  it('waits at least as long as the answer asked', () => {
    expect(waitOf(1, 1000)).toBe(1000)
    expect(waitOf(3, 1000)).toBe(2000)
  })
})
