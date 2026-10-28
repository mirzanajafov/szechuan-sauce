import type { Told, ToldHold } from '@szechuan/invariants'
import { payAnswer, purchaseAnswer } from './answers.ts'
import type { RequestRecord } from './records.ts'

export function toldFrom(records: readonly RequestRecord[], accountOf: (buyer: number) => string): Told {
  const holds: ToldHold[] = []
  const orders: string[] = []
  for (const record of records) {
    if (record.delivery !== 'answered') continue
    if (record.type === 'purchase') {
      const answer = purchaseAnswer(record.answer)
      if (answer?.outcome === 'held' || answer?.outcome === 'replay' || answer?.outcome === 'already_reserved') {
        const { id, idempotencyKey, expiresAt } = answer.reservation
        holds.push({ accountId: accountOf(record.buyer), idempotencyKey, reservationId: id, expiresAt: new Date(expiresAt) })
      }
    }
    if (record.type === 'pay') {
      const answer = payAnswer(record.answer)
      if (answer?.outcome === 'confirmed') orders.push(answer.reservation.id)
    }
  }
  return { holds, orders }
}
