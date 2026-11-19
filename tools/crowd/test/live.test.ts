import type { RequestRecord } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import { crowdNumbers } from '../src/live.ts'

const reservation = { id: 'r1', status: 'held', idempotencyKey: 'buyer-1-key-1', expiresAt: '2026-11-19T10:00:25.000Z', confirmedAt: null }

function aRecord(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    buyer: 0,
    actor: 'human',
    type: 'purchase',
    key: 'buyer-0-key-1',
    scheduledAt: 1000,
    sentAt: 1000,
    leftQueueAt: 1001,
    endedAt: 1100,
    delivery: 'answered',
    status: 201,
    answer: { outcome: 'held', reservation },
    late: null,
    ...overrides,
  }
}

const soldOut = (final: boolean) => ({ status: 409, answer: { outcome: 'sold_out', final } })
const arrivalOf = (buyer: number) => 1000 + buyer * 10

describe("the crowd's live numbers", () => {
  it("count a buyer who heard a hold, late or not, take the p99 over the holds answered in time, and the share of winners an earlier loser didn't get", () => {
    const records = [
      aRecord({ buyer: 0, endedAt: 1200 }),
      aRecord({ buyer: 1, ...soldOut(true) }),
      aRecord({ buyer: 2, scheduledAt: 1020, endedAt: 1320 }),
      aRecord({ buyer: 3, delivery: 'timed_out', status: null, answer: null, late: { status: 201, answer: { outcome: 'held', reservation } } }),
    ]

    expect(crowdNumbers(records, arrivalOf, 4)).toEqual({ buyers: 4, winners: 3, holdP99Ms: 300, earlierLoserShare: 2 / 3 })
  })

  it('leave out a buyer told a sold-out that may still change, and give no share until there is a loser', () => {
    const records = [aRecord({ buyer: 0 }), aRecord({ buyer: 1, ...soldOut(false) })]

    expect(crowdNumbers(records, arrivalOf, 2)).toMatchObject({ winners: 1, earlierLoserShare: null })
  })

  it('give no p99 before any hold', () => {
    expect(crowdNumbers([aRecord({ ...soldOut(true) })], arrivalOf, 1)).toEqual({ buyers: 1, winners: 0, holdP99Ms: null, earlierLoserShare: null })
  })
})
