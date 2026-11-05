import { describe, expect, it } from 'vitest'
import type { RequestRecord, RequestType } from '../src/records.ts'
import { toldFrom } from '../src/told.ts'
import { aReservationView } from './builders.ts'

function answered(buyer: number, type: RequestType, answer: unknown, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    buyer,
    type,
    key: null,
    scheduledAt: 0,
    sentAt: 0,
    leftQueueAt: 0,
    endedAt: 10,
    delivery: 'answered',
    status: 200,
    answer,
    late: null,
    ...overrides,
  }
}

describe('what the generator was told', () => {
  it('takes the holds a purchase or a poll was told and the orders a payment was told, from answered records only', () => {
    const held = (id: string) => ({ outcome: 'held', reservation: aReservationView({ id, idempotencyKey: `key-${id}` }) })
    const records = [
      answered(1, 'purchase', held('r1')),
      answered(2, 'purchase', { outcome: 'queued', requestId: '7' }),
      answered(2, 'poll', held('r2')),
      answered(3, 'poll', held('r3'), { delivery: 'timed_out', status: null, answer: null, late: { status: 201, answer: held('r3') } }),
      answered(1, 'pay', { outcome: 'confirmed', reservation: aReservationView({ id: 'r1', status: 'confirmed' }) }),
    ]

    const told = toldFrom(records, (buyer) => `account-${String(buyer)}`)

    expect(told.holds.map(({ accountId, reservationId }) => [accountId, reservationId])).toEqual([
      ['account-1', 'r1'],
      ['account-2', 'r2'],
    ])
    expect(told.orders).toEqual(['r1'])
  })
})
