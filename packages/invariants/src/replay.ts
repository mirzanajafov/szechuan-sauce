import { type ColumnValue, parseMicros, type RowChange, type Transaction } from './decoding.ts'
import type { FinalState } from './end-state.ts'
import {
  type ClockCause,
  type DropFacts,
  isLive,
  longestPurchaseMs,
  microsecondStampUs,
  reservationStatuses,
  type ReservationStatus,
  type Violation,
} from './model.ts'

export interface SlotChange {
  slot: number
  at: Date
  live: boolean
}

export interface Replay {
  violations: Violation[]
  maxTaken: number
  longestOverdueMs: number
  soldOutAt: Date | null
  slotChanges: SlotChange[]
  available: number
  statuses: ReadonlyMap<string, ReservationStatus>
}

interface StreamReservation {
  id: string
  status: ReservationStatus
  slot: number | null
  expiresAt: number
  confirmedAt: number | null
  releasedAt: number | null
}

export function replay(drop: DropFacts, transactions: readonly Transaction[]): Replay {
  const replayer = new Replayer(drop)
  for (const transaction of transactions) replayer.apply(transaction)
  return replayer.result()
}

export function checkStreamAgainstEnd(replayed: Replay, state: FinalState): Violation[] {
  const violations: Violation[] = []
  const disagree = (message: string) => violations.push({ invariant: 'stream', message: `the change stream and Postgres disagree: ${message}` })
  if (state.available !== null && state.available !== replayed.available) {
    disagree(`available is ${String(replayed.available)} in the stream and ${String(state.available)} in Postgres`)
  }
  const inPostgres = new Map(state.reservations.map((reservation) => [reservation.id, reservation.status]))
  for (const [id, status] of inPostgres) {
    const streamed = replayed.statuses.get(id)
    if (streamed !== status) disagree(`reservation ${id} is ${streamed ?? 'missing'} in the stream and ${status} in Postgres`)
  }
  for (const [id, status] of replayed.statuses) if (!inPostgres.has(id)) disagree(`reservation ${id} is ${status} in the stream and missing in Postgres`)
  return violations
}

class Replayer {
  private readonly violations: Violation[] = []
  private readonly slotChanges: SlotChange[] = []
  private maxTaken = 0
  private longestOverdueMs = 0
  private soldOutAt: Date | null = null
  private readonly drop: DropFacts
  private readonly reservations = new Map<string, StreamReservation>()
  private readonly slotHolders = new Map<number, number>()
  private available: number
  private taken = 0
  private lastGap = 0
  private handedOut = 0

  constructor(drop: DropFacts) {
    this.drop = drop
    this.available = drop.stock
  }

  result(): Replay {
    return {
      violations: this.violations,
      maxTaken: this.maxTaken,
      longestOverdueMs: this.longestOverdueMs,
      soldOutAt: this.soldOutAt,
      slotChanges: this.slotChanges,
      available: this.available,
      statuses: new Map([...this.reservations].map(([id, reservation]) => [id, reservation.status])),
    }
  }

  apply(transaction: Transaction): void {
    this.handedOut = 0
    let touched = false
    for (const change of transaction.changes) {
      if (change.kind === 'TRUNCATE' && (change.table === 'drop_stock' || change.table === 'reservations')) {
        this.violate('stream', `${change.table} was truncated`)
        continue
      }
      if (change.table === 'drop_stock' && this.ours(change)) {
        touched = true
        this.applyStock(change)
      }
      if (change.table === 'reservations' && (this.ours(change) || this.reservations.has(String(change.columns.get('id'))))) {
        touched = true
        this.applyReservation(change, transaction)
      }
    }
    if (touched) this.check(transaction)
  }

  private ours(change: RowChange): boolean {
    return Number(change.columns.get('drop_id')) === this.drop.id
  }

  private check(transaction: Transaction): void {
    const { stock } = this.drop
    if (this.taken > stock && this.handedOut > 0) {
      this.violate('I1', `${String(this.taken)} units taken of ${String(stock)} after transaction ${transaction.xid}`)
    }
    this.maxTaken = Math.max(this.maxTaken, this.taken)
    const gap = this.drop.approach === 'redis' ? 0 : stock - this.available - this.taken
    if (gap !== this.lastGap) {
      this.violate(
        'I2',
        `the counter moved ${String(gap - this.lastGap)} out of step with the holds in transaction ${transaction.xid}: available ${String(this.available)}, taken ${String(this.taken)}, stock ${String(stock)}`,
      )
    }
    this.lastGap = gap
    if (this.soldOutAt === null && this.taken >= stock) this.soldOutAt = committedAt(transaction)
  }

  private applyStock(change: RowChange): void {
    if (change.kind === 'DELETE') this.violate('stream', `the counter of drop ${String(this.drop.id)} was deleted`)
    else this.available = Number(required(change.columns, 'available'))
  }

  private applyReservation(change: RowChange, transaction: Transaction): void {
    const id = required(change.columns, 'id')
    const previous = this.reservations.get(id)
    if (change.kind === 'DELETE') {
      this.violate('stream', `reservation ${id} was deleted`)
      if (previous && isLive(previous.status)) this.leaveLive(previous, committedAt(transaction))
      this.reservations.delete(id)
      return
    }
    const next = toReservation(change.columns)
    if (change.kind === 'INSERT') {
      if (previous) this.violate('stream', `reservation ${id} was inserted twice`)
      if (next.status !== 'held') this.violate('I4', `reservation ${id} was inserted ${next.status}, not held`)
      this.checkSchedule(id, transaction.committedAtMicros)
      this.reservations.set(id, next)
      if (isLive(next.status)) {
        this.handedOut += 1
        this.enterLive(next, committedAt(transaction))
      }
      return
    }
    if (!previous) {
      this.violate('stream', `reservation ${id} was updated before it was inserted`)
      return
    }
    this.checkTransition(previous, next)
    const movedSlot = isLive(previous.status) && isLive(next.status) && previous.slot !== next.slot
    if (movedSlot) this.violate('I1', `reservation ${id} moved from slot ${String(previous.slot)} to ${String(next.slot)} while it was live`)
    if (isLive(previous.status) && (!isLive(next.status) || movedSlot)) this.leaveLive(previous, committedAt(transaction))
    if (isLive(next.status) && !isLive(previous.status)) this.handedOut += 1
    if (isLive(next.status) && (!isLive(previous.status) || movedSlot)) this.enterLive(next, committedAt(transaction))
    this.reservations.set(id, next)
  }

  private checkSchedule(id: string, committedAtMicros: number): void {
    const startsAtMicros = this.drop.startsAt.getTime() * 1000
    if (committedAtMicros < startsAtMicros) {
      this.violate('schedule', `reservation ${id} committed before the start`, [
        {
          kind: 'inversion',
          atMicros: committedAtMicros,
          byMicros: committedAtMicros - startsAtMicros,
          resolutionUs: microsecondStampUs,
        },
      ])
    }
    const endsAt = this.drop.endsAt.getTime()
    const endedAt = this.drop.endedAt?.getTime() ?? Infinity
    const lastCommitMicros = (Math.min(endsAt, endedAt) + longestPurchaseMs) * 1000
    if (committedAtMicros > lastCommitMicros) {
      this.violate(
        'schedule',
        `reservation ${id} committed after the drop ended, plus the longest a purchase may take`,
        endedAt < endsAt
          ? undefined
          : [
              {
                kind: 'overrun',
                atMicros: committedAtMicros,
                byMicros: committedAtMicros - lastCommitMicros,
                withinMs: longestPurchaseMs,
                resolutionUs: microsecondStampUs,
              },
            ],
      )
    }
  }

  private checkTransition(previous: StreamReservation, next: StreamReservation): void {
    const moved = `reservation ${next.id} went from ${previous.status} to ${next.status}`
    if (previous.status !== 'held') {
      const unchanged =
        previous.status === next.status &&
        previous.slot === next.slot &&
        previous.expiresAt === next.expiresAt &&
        previous.confirmedAt === next.confirmedAt &&
        previous.releasedAt === next.releasedAt
      if (!unchanged) this.violate('I4', `${moved} and was written again after it had ended`)
      return
    }
    if (next.expiresAt !== previous.expiresAt) this.violate('I4', `reservation ${next.id} had its deadline moved`)
    if (next.status === 'expired' && (next.releasedAt === null || next.releasedAt < previous.expiresAt)) this.violate('I4', `${moved} before its deadline`)
    if (next.status === 'cancelled' && (next.releasedAt === null || next.releasedAt >= previous.expiresAt))
      this.violate('I4', `${moved} at or after its deadline`)
    if (next.status === 'confirmed' && (next.confirmedAt === null || next.confirmedAt >= previous.expiresAt)) {
      this.violate('I4', `${moved} at or after its deadline`)
    }
  }

  private enterLive(reservation: StreamReservation, at: Date): void {
    this.taken += 1
    if (this.drop.approach !== 'redis') return
    const { slot } = reservation
    if (slot === null) {
      this.violate('I1', `redis reservation ${reservation.id} holds no slot`)
      return
    }
    if (slot < 1 || slot > this.drop.stock)
      this.violate('I1', `reservation ${reservation.id} holds slot ${String(slot)}, outside 1 to ${String(this.drop.stock)}`)
    const holders = this.slotHolders.get(slot) ?? 0
    if (holders > 0) this.violate('I1', `slot ${String(slot)} is held twice, the second time by reservation ${reservation.id}`)
    this.slotHolders.set(slot, holders + 1)
    if (holders === 0) this.slotChanges.push({ slot, at, live: true })
  }

  private leaveLive(reservation: StreamReservation, at: Date): void {
    this.taken -= 1
    if (reservation.status === 'held') this.longestOverdueMs = Math.max(this.longestOverdueMs, (at.getTime() * 1000 - reservation.expiresAt) / 1000)
    if (this.drop.approach !== 'redis' || reservation.slot === null) return
    const holders = (this.slotHolders.get(reservation.slot) ?? 0) - 1
    if (holders > 0) {
      this.slotHolders.set(reservation.slot, holders)
      return
    }
    this.slotHolders.delete(reservation.slot)
    this.slotChanges.push({ slot: reservation.slot, at, live: false })
  }

  private violate(invariant: Violation['invariant'], message: string, clockCauses?: ClockCause[]): void {
    this.violations.push({ invariant, message, ...(clockCauses && { clockCauses }) })
  }
}

function committedAt({ committedAtMicros }: Transaction): Date {
  return new Date(Math.floor(committedAtMicros / 1000))
}

function toReservation(columns: ReadonlyMap<string, ColumnValue>): StreamReservation {
  const status = required(columns, 'status')
  const known = reservationStatuses.find((candidate) => candidate === status)
  if (!known) throw new Error(`unknown reservation status ${status}`)
  const slot = columns.get('slot') ?? null
  return {
    id: required(columns, 'id'),
    status: known,
    slot: slot === null ? null : Number(slot),
    expiresAt: parseMicros(required(columns, 'expires_at')),
    confirmedAt: optionalMicros(columns, 'confirmed_at'),
    releasedAt: optionalMicros(columns, 'released_at'),
  }
}

function required(columns: ReadonlyMap<string, ColumnValue>, name: string): string {
  const value = columns.get(name)
  if (value === undefined || value === null) throw new Error(`the change stream has no ${name}`)
  return value
}

function optionalMicros(columns: ReadonlyMap<string, ColumnValue>, name: string): number | null {
  const value = columns.get(name) ?? null
  return value === null ? null : parseMicros(value)
}
