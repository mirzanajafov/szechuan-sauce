import type { Told, ToldHold } from '@szechuan/invariants'
import { isHold, payAnswer, purchaseAnswer } from '@szechuan/contracts'
import { heardBody, type RequestRecord } from './records.ts'

export function toldFrom(records: readonly RequestRecord[], accountOf: (buyer: number) => string): Told {
  const holds: ToldHold[] = []
  const orders: string[] = []
  for (const record of records) {
    if (record.type === 'purchase' || record.type === 'poll') {
      const answer = purchaseAnswer(heardBody(record))
      if (isHold(answer)) {
        const { id, idempotencyKey, expiresAt } = answer.reservation
        holds.push({
          accountId: accountOf(record.buyer),
          idempotencyKey,
          reservationId: id,
          expiresAt: new Date(expiresAt),
          heardLate: record.delivery !== 'answered',
        })
      }
    }
    if (record.type === 'pay') {
      const answer = payAnswer(heardBody(record))
      if (answer?.outcome === 'confirmed') orders.push(answer.reservation.id)
    }
  }
  return { holds, orders }
}
