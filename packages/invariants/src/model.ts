export type Approach = 'naive' | 'update' | 'for_update' | 'optimistic' | 'redis' | 'queue'

export const reservationStatuses = ['held', 'confirmed', 'expired', 'cancelled'] as const

export type ReservationStatus = (typeof reservationStatuses)[number]

export type PaymentStatus = 'pending' | 'succeeded' | 'failed' | 'refunded'

export type QueuedRequestStatus = 'pending' | 'reserved' | 'sold_out'

export type Invariant = 'I1' | 'I2' | 'I3' | 'I4' | 'schedule' | 'stream'

export interface ClockInversion {
  kind: 'inversion'
  atMicros: number
  byMicros: number
  resolutionUs: number
}

export interface ClockOverrun {
  kind: 'overrun'
  atMicros: number
  byMicros: number
  withinMs: number
  resolutionUs: number
}

export const microsecondStampUs = 1
export const millisecondStampUs = 1000

export type ClockCause = ClockInversion | ClockOverrun

export function inversion(laterMicros: number, earlierMicros: number, resolutionUs: number): ClockInversion {
  return { kind: 'inversion', atMicros: laterMicros, byMicros: laterMicros - earlierMicros, resolutionUs }
}

export function overrun(atMicros: number, limitMicros: number, withinMs: number, resolutionUs: number): ClockOverrun {
  return { kind: 'overrun', atMicros, byMicros: atMicros - limitMicros, withinMs, resolutionUs }
}

export interface Violation {
  invariant: Invariant
  message: string
  clockCauses?: ClockCause[]
}

export interface DropFacts {
  id: number
  stock: number
  approach: Approach
  startsAt: Date
  endsAt: Date
  endedAt: Date | null
}

export interface Reservation {
  id: string
  accountId: string
  idempotencyKey: string
  status: ReservationStatus
  slot: number | null
  expiresAt: Date
  confirmedAt: Date | null
  releasedAt: Date | null
}

export interface QueuedRequest {
  id: number
  accountId: string
  status: QueuedRequestStatus
  reservationId: string | null
  createdAtMicros: number
  decidedAtMicros: number | null
}

export const longestPurchaseMs = 7000

export function isLive(status: ReservationStatus): boolean {
  return status === 'held' || status === 'confirmed'
}
