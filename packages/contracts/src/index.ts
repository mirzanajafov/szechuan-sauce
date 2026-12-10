export {
  cancelAnswer,
  createdSession,
  isFinalNo,
  isHold,
  isStillInLine,
  issuedChallenge,
  isTime,
  joinAnswer,
  payAnswer,
  purchaseAnswer,
  statusAnswer,
  waitAnswer,
} from './answers.ts'
export { checkBudgetMs, giveUpOnSoldOutMs, settledPollMs, verdictDueAfterTheSettleMs } from './crowd-timing.ts'
export { demoKeptForSeconds, demoKeys } from './demo-keys.ts'
export { fields, oneOf } from './json.ts'
export { approaches, choiceOf, crowdOf, crowdVerdictOf, currentOf, isApproach, isDropStatus, liveOf, startAnswerOf } from './parse.ts'

export type ReservationStatus = 'held' | 'confirmed' | 'expired' | 'cancelled'

export interface ReservationView {
  id: string
  status: ReservationStatus
  idempotencyKey: string
  expiresAt: string
  confirmedAt: string | null
}

export interface RateLimited {
  outcome: 'rate_limited'
  retryAfterMs: number
}

export type Wait = RateLimited | { outcome: 'busy'; retryAfterMs: number }

export type PurchaseAnswer =
  | { outcome: 'held'; reservation: ReservationView }
  | { outcome: 'replay'; reservation: ReservationView }
  | { outcome: 'already_reserved'; reservation: ReservationView }
  | { outcome: 'sold_out'; final: boolean }
  | { outcome: 'ended' }
  | { outcome: 'not_started'; startsAt: string }
  | { outcome: 'queued'; requestId: string }
  | { outcome: 'not_admitted' }
  | RateLimited
  | { outcome: 'busy'; retryAfterMs: number }

export type PollAnswer = Extract<PurchaseAnswer, { outcome: 'held' | 'sold_out' | 'queued' }>

export type PayAnswer =
  | { outcome: 'confirmed'; reservation: ReservationView }
  | { outcome: 'payment_failed' }
  | { outcome: 'in_progress' }
  | { outcome: 'too_late'; reservation: ReservationView }
  | { outcome: 'busy'; retryAfterMs: number }

export type ChallengeRefusal = 'not a challenge' | 'for another session' | 'for another drop' | 'expired' | 'not solved'

export type TicketRefusal = 'not a ticket' | 'for another session' | 'for another drop'

export type JoinAnswer =
  | { outcome: 'joined'; ticket: string }
  | { outcome: 'refused'; reason: ChallengeRefusal }
  | { outcome: 'not_open'; opensAt: string }
  | { outcome: 'ended' }
  | { outcome: 'capped' }
  | RateLimited
  | { outcome: 'busy'; retryAfterMs: number }

export type StatusAnswer =
  | { outcome: 'admitted'; admission: string; expiresAt: string }
  | { outcome: 'lapsed' }
  | { outcome: 'sold_out'; final: true }
  | { outcome: 'sold_out'; final: false; ahead: number; retryAfterMs: number }
  | { outcome: 'waiting'; ahead: number; retryAfterMs: number }
  | { outcome: 'too_early'; retryAfterMs: number }
  | { outcome: 'refused'; reason: TicketRefusal }
  | { outcome: 'ended' }
  | { outcome: 'busy'; retryAfterMs: number }

export interface IssuedChallenge {
  challenge: string
  difficulty: number
  expiresAt: string
}

export interface CreatedSession {
  accountId: string
  token: string
}

export type CancelAnswer =
  | { outcome: 'cancelled'; reservation: ReservationView }
  | { outcome: 'already_ended'; reservation: ReservationView }
  | { outcome: 'busy'; retryAfterMs: number }

export type BotMutant = 'M12' | 'M13' | 'M14' | 'M15'

export type Approach = 'naive' | 'update' | 'for_update' | 'optimistic' | 'redis' | 'queue'

export type DropStatus = 'scheduled' | 'open' | 'selling' | 'sold_out' | 'ended' | 'settled'

export interface DemoChoice {
  approach: Approach
  room: boolean
}

export interface DemoDrop {
  id: number
  approach: Approach
  room: boolean
  stock: number
  status: DropStatus
  startsAt: string
  endsAt: string
}

export type DemoStartAnswer =
  | { outcome: 'started'; drop: DemoDrop }
  | { outcome: 'running'; drop: DemoDrop }
  | { outcome: 'cooling_down'; retryAfterMs: number }
  | RateLimited
  | { outcome: 'busy'; retryAfterMs: number }

export interface DemoLine {
  waiting: number
  admitted: number
}

export interface DemoLive {
  dropId: number
  status: DropStatus
  sellable: number
  held: number
  confirmed: number
  oversold: number
  line: DemoLine | null
}

export interface DemoViolation {
  invariant: string
  message: string
}

export type DemoTold = 'checked' | 'none sent' | 'unknown'

export type CrowdVerdict = { state: 'checked'; told: DemoTold; violations: DemoViolation[] } | { state: 'unchecked'; reason: string }

export type DemoVerdict = { state: 'pending' } | { state: 'missing' } | CrowdVerdict

export interface DemoCrowd {
  buyers: number
  winners: number
  holdP99Ms: number | null
  earlierLoserShare: number | null
}

export interface DemoCurrent {
  drop: DemoDrop
  live: DemoLive | null
  verdict: DemoVerdict
  crowd: DemoCrowd | null
}
