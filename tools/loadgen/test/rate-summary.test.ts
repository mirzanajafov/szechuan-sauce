import { describe, expect, it } from 'vitest'
import { rateSummary } from '../src/rate-summary.ts'
import type { RequestRecord } from '../src/records.ts'

const aRecord = (overrides: Partial<RequestRecord> = {}): RequestRecord => ({
  buyer: 0,
  client: null,
  type: 'probe',
  key: null,
  scheduledAt: 0,
  sentAt: 1,
  leftQueueAt: 2,
  endedAt: 10,
  delivery: 'answered',
  status: 200,
  answer: null,
  late: null,
  ...overrides,
})

describe("the constant-rate sender's summary", () => {
  it('leaves a request no instance was in turn for out of its latencies and its waits, and counts it as unanswered', () => {
    const answered = [aRecord({ endedAt: 10 }), aRecord({ endedAt: 20 }), aRecord({ endedAt: 30 })]
    const turnedAway = aRecord({ delivery: 'failed', leftQueueAt: null, endedAt: 1, status: null })

    const summary = rateSummary([...answered, turnedAway, turnedAway, turnedAway], [])

    expect(summary.latency).toMatchObject({ count: 3, p50: 20 })
    expect(summary.latencyFromDispatch).toMatchObject({ count: 3, p50: 18 })
    expect(summary.queueWait).toMatchObject({ count: 3, p50: 1 })
    expect(summary.scheduleLag.count).toBe(6)
    expect(summary.unanswered).toBe(3)
  })
})
