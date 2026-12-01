import type {
  CancelAnswer,
  ChallengeRefusal,
  CreatedSession,
  IssuedChallenge,
  JoinAnswer,
  PayAnswer,
  PurchaseAnswer,
  ReservationStatus,
  ReservationView,
  StatusAnswer,
  TicketRefusal,
  Wait,
} from './index.ts'
import { fields, oneOf } from './json.ts'

const statuses: Record<ReservationStatus, true> = { held: true, confirmed: true, expired: true, cancelled: true }
const ticketRefusals: Record<TicketRefusal, true> = { 'not a ticket': true, 'for another session': true, 'for another drop': true }
const challengeRefusals: Record<ChallengeRefusal, true> = {
  'not a challenge': true,
  'for another session': true,
  'for another drop': true,
  expired: true,
  'not solved': true,
}

export function isTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function reservation(value: unknown): ReservationView | undefined {
  const view = fields(value)
  if (!view) return undefined
  const { id, status, idempotencyKey, expiresAt, confirmedAt } = view
  if (typeof id !== 'string' || typeof idempotencyKey !== 'string' || !isTime(expiresAt) || !oneOf(statuses, status)) return undefined
  if (confirmedAt !== null && !isTime(confirmedAt)) return undefined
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
    case 'ended':
      return { outcome: 'ended' }
    case 'sold_out':
      return typeof answer.final === 'boolean' ? { outcome: 'sold_out', final: answer.final } : undefined
    case 'not_started':
      return isTime(answer.startsAt) ? { outcome: 'not_started', startsAt: answer.startsAt } : undefined
    case 'queued':
      return typeof answer.requestId === 'string' ? { outcome: 'queued', requestId: answer.requestId } : undefined
    case 'not_admitted':
      return { outcome: 'not_admitted' }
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
    case 'busy':
      return typeof answer.retryAfterMs === 'number' ? { outcome: 'busy', retryAfterMs: answer.retryAfterMs } : undefined
    default:
      return undefined
  }
}

export function issuedChallenge(body: unknown): IssuedChallenge | undefined {
  const { challenge, difficulty, expiresAt } = fields(body) ?? {}
  return typeof challenge === 'string' && typeof difficulty === 'number' && isTime(expiresAt) ? { challenge, difficulty, expiresAt } : undefined
}

export function joinAnswer(body: unknown): JoinAnswer | undefined {
  const answer = fields(body)
  switch (answer?.outcome) {
    case 'joined':
      return typeof answer.ticket === 'string' ? { outcome: 'joined', ticket: answer.ticket } : undefined
    case 'refused':
      return oneOf(challengeRefusals, answer.reason) ? { outcome: 'refused', reason: answer.reason } : undefined
    case 'not_open':
      return isTime(answer.opensAt) ? { outcome: 'not_open', opensAt: answer.opensAt } : undefined
    case 'ended':
      return { outcome: 'ended' }
    case 'capped':
      return { outcome: 'capped' }
    case 'rate_limited':
    case 'busy':
      return typeof answer.retryAfterMs === 'number' ? { outcome: answer.outcome, retryAfterMs: answer.retryAfterMs } : undefined
    default:
      return undefined
  }
}

export function statusAnswer(body: unknown): StatusAnswer | undefined {
  const answer = fields(body)
  switch (answer?.outcome) {
    case 'admitted':
      return typeof answer.admission === 'string' && typeof answer.expiresAt === 'string'
        ? { outcome: 'admitted', admission: answer.admission, expiresAt: answer.expiresAt }
        : undefined
    case 'waiting':
      return typeof answer.ahead === 'number' && typeof answer.retryAfterMs === 'number'
        ? { outcome: 'waiting', ahead: answer.ahead, retryAfterMs: answer.retryAfterMs }
        : undefined
    case 'too_early':
    case 'busy':
      return typeof answer.retryAfterMs === 'number' ? { outcome: answer.outcome, retryAfterMs: answer.retryAfterMs } : undefined
    case 'sold_out':
      if (answer.final === true) return { outcome: 'sold_out', final: true }
      return answer.final === false && typeof answer.ahead === 'number' && typeof answer.retryAfterMs === 'number'
        ? { outcome: 'sold_out', final: false, ahead: answer.ahead, retryAfterMs: answer.retryAfterMs }
        : undefined
    case 'refused':
      return oneOf(ticketRefusals, answer.reason) ? { outcome: 'refused', reason: answer.reason } : undefined
    case 'lapsed':
    case 'ended':
      return { outcome: answer.outcome }
    default:
      return undefined
  }
}

export function cancelAnswer(body: unknown): CancelAnswer | undefined {
  const answer = fields(body)
  switch (answer?.outcome) {
    case 'cancelled':
    case 'already_ended': {
      const view = reservation(answer.reservation)
      return view && { outcome: answer.outcome, reservation: view }
    }
    case 'busy':
      return typeof answer.retryAfterMs === 'number' ? { outcome: 'busy', retryAfterMs: answer.retryAfterMs } : undefined
    default:
      return undefined
  }
}

export function waitAnswer(body: unknown): Wait | undefined {
  const { outcome, retryAfterMs } = fields(body) ?? {}
  return (outcome === 'rate_limited' || outcome === 'busy') && typeof retryAfterMs === 'number' ? { outcome, retryAfterMs } : undefined
}

export function createdSession(body: unknown): CreatedSession | undefined {
  const { accountId, token } = fields(body) ?? {}
  return typeof accountId === 'string' && typeof token === 'string' ? { accountId, token } : undefined
}

type Hold = Extract<PurchaseAnswer, { reservation: ReservationView }>

export function isHold(answer: PurchaseAnswer | undefined): answer is Hold {
  return answer?.outcome === 'held' || answer?.outcome === 'replay' || answer?.outcome === 'already_reserved'
}

export function isFinalNo(answer: PurchaseAnswer | undefined): boolean {
  return answer?.outcome === 'ended' || (answer?.outcome === 'sold_out' && answer.final)
}

type StillInLine = Extract<StatusAnswer, { outcome: 'waiting' | 'too_early' } | { outcome: 'sold_out'; final: false }>

export function isStillInLine(answer: StatusAnswer | undefined): answer is StillInLine {
  return answer?.outcome === 'waiting' || answer?.outcome === 'too_early' || (answer?.outcome === 'sold_out' && !answer.final)
}
