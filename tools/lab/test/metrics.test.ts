import { describe, expect, it } from 'vitest'
import { capacityMetrics, dropMetrics, lagged } from '../src/metrics.ts'
import { aRecord, soldOut } from './builders.ts'

describe('a drop run', () => {
  it('counts a buyer with a hold as a winner, one told a final sold out as a loser, and one who gave up as neither', () => {
    const records = [
      aRecord({ buyer: 1 }),
      soldOut(2, false),
      soldOut(2, true, { scheduledAt: 3000, sentAt: 3000, leftQueueAt: 3000, endedAt: 3010 }),
      soldOut(3, false),
      aRecord({ buyer: 3, delivery: 'timed_out', status: null, answer: null, scheduledAt: 2000, sentAt: 2000, leftQueueAt: 2000, endedAt: 12_000 }),
    ]

    expect(dropMetrics(records, 0, 500, 60_000)).toMatchObject({ humans: 3, winners: 1, losers: 1, gaveUp: 1, timeToSellOutMs: 500, timeToEndMs: 60_000 })
  })

  it('ties everyone who arrived before the start at the start, so the order among them is no inversion', () => {
    const records = [aRecord({ buyer: 1, scheduledAt: -300, sentAt: -300 }), soldOut(2, true, { scheduledAt: -100, sentAt: -100 })]

    expect(dropMetrics(records, 0, 0, 1000).fairness.arrival).toEqual({ earlierLoserShare: 0, pairInversionRate: 0 })
  })

  it('orders buyers by when the system first heard from them after the start, apart from when they arrived', () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 100, sentAt: 100, leftQueueAt: 900 }),
      soldOut(2, true, { scheduledAt: 200, sentAt: 200, leftQueueAt: 300 }),
    ]

    expect(dropMetrics(records, 0, 0, 1000).fairness).toEqual({
      arrival: { earlierLoserShare: 0, pairInversionRate: 0 },
      firstRequest: { earlierLoserShare: 1, pairInversionRate: 1 },
    })
  })

  it('times the winning and the losing purchases apart from the scheduled send, and the wait in the proxy queue on its own', () => {
    const records = [aRecord({ buyer: 1, scheduledAt: 0, leftQueueAt: 40, endedAt: 50 }), soldOut(2, true, { scheduledAt: 0, leftQueueAt: 5, endedAt: 7 })]

    expect(dropMetrics(records, 0, 0, 1000).purchase).toEqual({
      winners: { count: 1, p50: 50, p99: 50, p999: 50, max: 50 },
      losers: { count: 1, p50: 7, p99: 7, p999: 7, max: 7 },
      queue: { count: 2, p50: 5, p99: 40, p999: 40, max: 40 },
    })
  })

  it('counts busy answers apart from errors, and timeouts and cut connections as errors', () => {
    const records = [
      aRecord({ buyer: 1 }),
      aRecord({ buyer: 2, status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 } }),
      aRecord({ buyer: 3, delivery: 'failed', status: null, answer: null }),
      aRecord({ buyer: 4, delivery: 'timed_out', status: null, answer: null }),
    ]

    expect(dropMetrics(records, 0, 0, 1000).requests).toMatchObject({ count: 4, errorShare: 0.5, busyShare: 0.25 })
  })
})

describe('a capacity cell', () => {
  const window = (count: number, latencyMs: number) =>
    Array.from({ length: count }, (_, index) => {
      const scheduledAt = 3000 + (index * 10_000) / count
      return aRecord({ buyer: index, scheduledAt, sentAt: scheduledAt, leftQueueAt: scheduledAt, endedAt: scheduledAt + latencyMs })
    })

  it('counts only the purchases scheduled in the measured window, and sustains a step when all of them hold quickly', () => {
    const warmUp = aRecord({ buyer: 9999, status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 }, scheduledAt: 2999 })

    expect(capacityMetrics([warmUp, ...window(1000, 20)], 0, 100)).toMatchObject({
      offered: 100,
      achieved: 100,
      sustained: true,
      notHeld: { busy: 0, failed: 0, refused: 0 },
    })
  })

  it('does not sustain a step whose p99 reaches 100 ms, or that holds less than 95% of the offered rate', () => {
    expect(capacityMetrics(window(1000, 100), 0, 100).sustained).toBe(false)
    expect(capacityMetrics(window(940, 20), 0, 100).sustained).toBe(false)
  })

  it('does not sustain a step with a single purchase answered busy', () => {
    const [first, ...rest] = window(1000, 20)
    const busy = aRecord({ ...first, status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 } })

    expect(capacityMetrics([busy, ...rest], 0, 100)).toMatchObject({ sustained: false, notHeld: { busy: 1, failed: 0, refused: 0 } })
  })
})

describe('the generator', () => {
  it('invalidates a run whose schedule lag reached 20 ms at p99', () => {
    const late = Array.from({ length: 100 }, (_, buyer) => aRecord({ buyer, scheduledAt: 0, sentAt: buyer < 98 ? 1 : 25 }))

    expect(lagged(dropMetrics(late, 0, 0, 1000))).toEqual(["the generator's schedule lag was 25.0 ms at p99, over 20 ms"])
  })
})
