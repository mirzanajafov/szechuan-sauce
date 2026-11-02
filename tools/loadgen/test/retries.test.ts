import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { now } from '../src/clock.ts'
import type { Random } from '../src/random.ts'
import { retryAt } from '../src/retries.ts'

const longest: Random = { next: () => 1, between: (_, max) => max, chance: () => true, lognormal: (median) => median }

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
})
