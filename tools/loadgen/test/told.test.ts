import { describe, expect, it } from 'vitest'
import type { RequestRecord, RequestType } from '../src/records.ts'
import { toldFrom } from '../src/told.ts'
import { aReservationView } from './builders.ts'

function aRecord(buyer: number, type: RequestType, answer: unknown, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    buyer,
    client: { actor: 'human', address: '198.18.0.1' },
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
  it('takes the holds a purchase or a poll was told and the orders a payment was told, whether the answer came in time or after the client stopped waiting', () => {
    const held = (id: string) => ({ outcome: 'held', reservation: aReservationView({ id, idempotencyKey: `key-${id}` }) })
    const records = [
      aRecord(1, 'purchase', held('r1')),
      aRecord(2, 'purchase', { outcome: 'queued', requestId: '7' }),
      aRecord(2, 'poll', held('r2')),
      aRecord(3, 'poll', held('r3'), { delivery: 'timed_out', status: null, answer: null, late: { status: 201, answer: held('r3') } }),
      aRecord(1, 'pay', { outcome: 'confirmed', reservation: aReservationView({ id: 'r1', status: 'confirmed' }) }),
      aRecord(3, 'pay', null, {
        delivery: 'timed_out',
        status: null,
        late: { status: 200, answer: { outcome: 'confirmed', reservation: aReservationView({ id: 'r3', status: 'confirmed' }) } },
      }),
      aRecord(4, 'purchase', null, { delivery: 'dropped', status: null }),
      aRecord(5, 'purchase', null, { delivery: 'timed_out', status: null, late: null }),
    ]

    const told = toldFrom(records, (buyer) => `account-${String(buyer)}`)

    expect(told.holds.map(({ accountId, reservationId, heardLate }) => [accountId, reservationId, heardLate])).toEqual([
      ['account-1', 'r1', false],
      ['account-2', 'r2', false],
      ['account-3', 'r3', true],
    ])
    expect(told.orders).toEqual(['r1', 'r3'])
  })
})

describe('what every actor was told', () => {
  it("includes a bot's holds and orders, so the checker holds bots to every invariant a human is held to", () => {
    const bot = 200_001
    const records = [
      aRecord(bot, 'purchase', { outcome: 'held', reservation: aReservationView({ id: 'bot-hold' }) }, { client: { actor: 'hammer', address: '198.19.0.1' } }),
    ]

    expect(toldFrom(records, (buyer) => `account-${String(buyer)}`).holds).toEqual([expect.objectContaining({ accountId: `account-${String(bot)}` })])
  })
})
