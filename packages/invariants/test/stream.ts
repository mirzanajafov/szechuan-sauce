import type { ColumnValue, RowChange, Transaction } from '../src/decoding.ts'
import type { DropFacts, QueuedRequest, QueuedRequestStatus, Reservation } from '../src/model.ts'

export const start = new Date('2026-10-28T12:00:00Z')

export function at(seconds: number): Date {
  return new Date(start.getTime() + seconds * 1000)
}

export function microsAt(seconds: number): number {
  return start.getTime() * 1000 + Math.round(seconds * 1_000_000)
}

export function aDrop(overrides: Partial<DropFacts> = {}): DropFacts {
  return { id: 7, stock: 2, approach: 'update', startsAt: start, endsAt: at(120), endedAt: null, ...overrides }
}

export function aReservation(id: string, overrides: Partial<Reservation> = {}): Reservation {
  return {
    id,
    accountId: `account-${id}`,
    idempotencyKey: `key-${id}`,
    status: 'held',
    slot: null,
    expiresAt: at(10),
    confirmedAt: null,
    releasedAt: null,
    ...overrides,
  }
}

function streamTime(date: Date | null): ColumnValue {
  return date?.toISOString().replace('T', ' ').replace('Z', '+00') ?? null
}

function reservationColumns(reservation: Reservation, dropId: number): Map<string, ColumnValue> {
  return new Map<string, ColumnValue>([
    ['id', reservation.id],
    ['drop_id', String(dropId)],
    ['account_id', reservation.accountId],
    ['idempotency_key', reservation.idempotencyKey],
    ['status', reservation.status],
    ['slot', reservation.slot === null ? null : String(reservation.slot)],
    ['expires_at', streamTime(reservation.expiresAt)],
    ['confirmed_at', streamTime(reservation.confirmedAt)],
    ['released_at', streamTime(reservation.releasedAt)],
  ])
}

export function aRequest(id: number, account: string, status: QueuedRequestStatus, overrides: Partial<QueuedRequest> = {}): QueuedRequest {
  return {
    id,
    accountId: `account-${account}`,
    status,
    reservationId: status === 'reserved' ? account : null,
    createdAtMicros: microsAt(0),
    decidedAtMicros: status === 'pending' ? null : microsAt(id),
    ...overrides,
  }
}

export function inserted(reservation: Reservation, dropId = 7): RowChange {
  return { table: 'reservations', kind: 'INSERT', columns: reservationColumns(reservation, dropId) }
}

export function updated(reservation: Reservation, dropId = 7): RowChange {
  return { table: 'reservations', kind: 'UPDATE', columns: reservationColumns(reservation, dropId) }
}

export function counter(available: number, dropId = 7): RowChange {
  return {
    table: 'drop_stock',
    kind: 'UPDATE',
    columns: new Map<string, ColumnValue>([
      ['drop_id', String(dropId)],
      ['available', String(available)],
    ]),
  }
}

export function withColumns(change: RowChange, overrides: Record<string, ColumnValue>): RowChange {
  return { ...change, columns: new Map([...change.columns, ...Object.entries(overrides)]) }
}

let xid = 1000

export function committed(seconds: number, ...changes: RowChange[]): Transaction {
  xid += 1
  return { xid: String(xid), committedAt: at(seconds), committedAtMicros: microsAt(seconds), changes }
}
