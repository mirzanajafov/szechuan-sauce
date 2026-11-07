export type ReservationStatus = 'held' | 'confirmed' | 'expired' | 'cancelled'

export interface ReservationView {
  id: string
  status: ReservationStatus
  idempotencyKey: string
  expiresAt: string
  confirmedAt: string | null
}

export type PurchaseAnswer =
  | { outcome: 'held'; reservation: ReservationView }
  | { outcome: 'replay'; reservation: ReservationView }
  | { outcome: 'already_reserved'; reservation: ReservationView }
  | { outcome: 'sold_out'; final: boolean }
  | { outcome: 'ended' }
  | { outcome: 'not_started'; startsAt: string }
  | { outcome: 'queued'; requestId: string }
  | { outcome: 'not_admitted' }
  | { outcome: 'rate_limited'; retryAfterMs: number }
  | { outcome: 'busy'; retryAfterMs: number }

export type PollAnswer = Extract<PurchaseAnswer, { outcome: 'held' | 'sold_out' | 'queued' }>

export type PayAnswer =
  | { outcome: 'confirmed'; reservation: ReservationView }
  | { outcome: 'payment_failed' }
  | { outcome: 'in_progress' }
  | { outcome: 'too_late'; reservation: ReservationView }
  | { outcome: 'busy'; retryAfterMs: number }

export type CancelAnswer =
  | { outcome: 'cancelled'; reservation: ReservationView }
  | { outcome: 'already_ended'; reservation: ReservationView }
  | { outcome: 'busy'; retryAfterMs: number }

export const tickFailedPhrase = 'failed, and the same failure is retried quietly:'
export const tickRecoveredPhrase = 'works again'
export type TickFailedPhrase = typeof tickFailedPhrase
export type TickRecoveredPhrase = typeof tickRecoveredPhrase
