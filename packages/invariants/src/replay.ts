import { type ColumnValue, parseTimestamp, type RowChange, type Transaction } from './decoding.ts'
import { type DropFacts, isLive, longestPurchaseMs, type Reservation, type ReservationStatus, type Violation } from './model.ts'

export interface ReplayedReservation extends Reservation {
  heldAt: Date
}

export interface SlotChange {
  slot: number
  at: Date
  live: boolean
}

export interface Replay {
  violations: Violation[]
  maxTaken: number
  soldOutAt: Date | null
  reservations: ReadonlyMap<string, ReplayedReservation>
  slotChanges: SlotChange[]
}

const statuses: readonly ReservationStatus[] = ['held', 'confirmed', 'expired', 'cancelled']

export function replay(drop: DropFacts, transactions: readonly Transaction[]): Replay {
  const replayer = new Replayer(drop)
  for (const transaction of transactions) replayer.apply(transaction)
  return {
    violations: replayer.violations,
    maxTaken: replayer.maxTaken,
    soldOutAt: replayer.soldOutAt,
    reservations: replayer.reservations,
    slotChanges: replayer.slotChanges,
  }
}

class Replayer {
  readonly violations: Violation[] = []
  readonly reservations = new Map<string, ReplayedReservation>()
  readonly slotChanges: SlotChange[] = []
  maxTaken = 0
  soldOutAt: Date | null = null
  private readonly drop: DropFacts
  private readonly liveSlots = new Set<number>()
  private available: number
  private taken = 0

  constructor(drop: DropFacts) {
    this.drop = drop
    this.available = drop.stock
  }

  apply(transaction: Transaction): void {
    for (const change of transaction.changes) {
      if (Number(change.columns.get('drop_id')) !== this.drop.id) continue
      if (change.table === 'drop_stock') this.applyStock(change)
      if (change.table === 'reservations') this.applyReservation(change, transaction)
    }
    this.maxTaken = Math.max(this.maxTaken, this.taken)
    const { stock } = this.drop
    if (this.taken > stock) this.violate('I1', `${String(this.taken)} units taken of ${String(stock)} after transaction ${transaction.xid}`)
    if (this.drop.approach !== 'redis' && this.available + this.taken !== stock) {
      this.violate(
        'I2',
        `available ${String(this.available)} and taken ${String(this.taken)} don't add up to ${String(stock)} after transaction ${transaction.xid}`,
      )
    }
    if (this.soldOutAt === null && this.taken >= stock) this.soldOutAt = transaction.committedAt
  }

  private applyStock(change: RowChange): void {
    if (change.kind === 'DELETE') this.violate('stream', `the counter of drop ${String(this.drop.id)} was deleted`)
    else this.available = Number(required(change.columns, 'available'))
  }

  private applyReservation(change: RowChange, transaction: Transaction): void {
    const next = toReservation(change.columns)
    if (change.kind === 'DELETE') {
      this.violate('stream', `reservation ${next.id} was deleted`)
      return
    }
    const previous = this.reservations.get(next.id)
    if (change.kind === 'INSERT') {
      if (previous) this.violate('stream', `reservation ${next.id} was inserted twice`)
      this.checkSchedule(next, transaction.committedAt)
      this.reservations.set(next.id, { ...next, heldAt: transaction.committedAt })
      if (isLive(next.status)) this.enterLive(next, transaction.committedAt)
      return
    }
    if (!previous) {
      this.violate('stream', `reservation ${next.id} was updated before it was inserted`)
      return
    }
    this.checkTransition(previous, next)
    if (isLive(previous.status) && !isLive(next.status)) this.leaveLive(previous, transaction.committedAt)
    if (!isLive(previous.status) && isLive(next.status)) this.enterLive(next, transaction.committedAt)
    this.reservations.set(next.id, { ...next, heldAt: previous.heldAt })
  }

  private checkSchedule(reservation: Reservation, committedAt: Date): void {
    if (committedAt < this.drop.startsAt) this.violate('schedule', `reservation ${reservation.id} committed before the start`)
    if (committedAt.getTime() > this.drop.endsAt.getTime() + longestPurchaseMs) {
      this.violate('schedule', `reservation ${reservation.id} committed after the end plus the longest a purchase may take`)
    }
  }

  private checkTransition(previous: Reservation, next: Reservation): void {
    if (previous.status === next.status) return
    const moved = `reservation ${next.id} went from ${previous.status} to ${next.status}`
    if (previous.status !== 'held') this.violate('I4', `${moved} after it had ended`)
    else if (next.status === 'expired' && (next.releasedAt === null || next.releasedAt < next.expiresAt)) this.violate('I4', `${moved} before its deadline`)
    else if (next.status === 'confirmed' && (next.confirmedAt === null || next.confirmedAt >= next.expiresAt))
      this.violate('I4', `${moved} at or after its deadline`)
  }

  private enterLive(reservation: Reservation, at: Date): void {
    this.taken += 1
    if (this.drop.approach !== 'redis') return
    const { slot } = reservation
    if (slot === null) {
      this.violate('I1', `redis reservation ${reservation.id} holds no slot`)
      return
    }
    if (slot < 1 || slot > this.drop.stock)
      this.violate('I1', `reservation ${reservation.id} holds slot ${String(slot)}, outside 1 to ${String(this.drop.stock)}`)
    if (this.liveSlots.has(slot)) this.violate('I1', `slot ${String(slot)} is held twice, the second time by reservation ${reservation.id}`)
    this.liveSlots.add(slot)
    this.slotChanges.push({ slot, at, live: true })
  }

  private leaveLive(reservation: Reservation, at: Date): void {
    this.taken -= 1
    if (this.drop.approach !== 'redis' || reservation.slot === null) return
    this.liveSlots.delete(reservation.slot)
    this.slotChanges.push({ slot: reservation.slot, at, live: false })
  }

  private violate(invariant: Violation['invariant'], message: string): void {
    this.violations.push({ invariant, message })
  }
}

function toReservation(columns: ReadonlyMap<string, ColumnValue>): Reservation {
  const status = required(columns, 'status')
  const known = statuses.find((candidate) => candidate === status)
  if (!known) throw new Error(`unknown reservation status ${status}`)
  const slot = columns.get('slot') ?? null
  return {
    id: required(columns, 'id'),
    accountId: required(columns, 'account_id'),
    idempotencyKey: required(columns, 'idempotency_key'),
    status: known,
    slot: slot === null ? null : Number(slot),
    expiresAt: parseTimestamp(required(columns, 'expires_at')),
    confirmedAt: optionalTimestamp(columns, 'confirmed_at'),
    releasedAt: optionalTimestamp(columns, 'released_at'),
  }
}

function required(columns: ReadonlyMap<string, ColumnValue>, name: string): string {
  const value = columns.get(name)
  if (value === undefined || value === null) throw new Error(`the change stream has no ${name}`)
  return value
}

function optionalTimestamp(columns: ReadonlyMap<string, ColumnValue>, name: string): Date | null {
  const value = columns.get(name) ?? null
  return value === null ? null : parseTimestamp(value)
}
