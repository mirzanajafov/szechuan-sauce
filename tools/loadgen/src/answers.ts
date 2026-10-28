import type { PayAnswer, PurchaseAnswer, ReservationView } from '@szechuan/contracts'

type Fields = Record<string, unknown>

function fields(body: unknown): Fields | undefined {
  return typeof body === 'object' && body !== null ? Object.fromEntries(Object.entries(body)) : undefined
}

function reservation(value: unknown): ReservationView | undefined {
  const view = fields(value)
  if (!view) return undefined
  const { id, status, idempotencyKey, expiresAt, confirmedAt } = view
  if (typeof id !== 'string' || typeof idempotencyKey !== 'string' || typeof expiresAt !== 'string') return undefined
  if (status !== 'held' && status !== 'confirmed' && status !== 'expired' && status !== 'cancelled') return undefined
  if (confirmedAt !== null && typeof confirmedAt !== 'string') return undefined
  return { id, status, idempotencyKey, expiresAt, confirmedAt }
}

export function purchaseAnswer(body: unknown): PurchaseAnswer | undefined {
  const answer = fields(body)
  switch (answer?.outcome) {
    case 'held':
    case 'replay':
    case 'already_reserved': {
      const view = reservation(answer.reservation)
      return view && { outcome: answer.outcome, reservation: view }
    }
    case 'sold_out':
      return typeof answer.final === 'boolean' ? { outcome: 'sold_out', final: answer.final } : undefined
    case 'not_started':
      return typeof answer.startsAt === 'string' ? { outcome: 'not_started', startsAt: answer.startsAt } : undefined
    case 'busy':
    case 'rate_limited':
      return typeof answer.retryAfterMs === 'number' ? { outcome: answer.outcome, retryAfterMs: answer.retryAfterMs } : undefined
    default:
      return undefined
  }
}

export function payAnswer(body: unknown): PayAnswer | undefined {
  const answer = fields(body)
  switch (answer?.outcome) {
    case 'confirmed':
    case 'too_late': {
      const view = reservation(answer.reservation)
      return view && { outcome: answer.outcome, reservation: view }
    }
    case 'payment_failed':
    case 'in_progress':
      return { outcome: answer.outcome }
    default:
      return undefined
  }
}
