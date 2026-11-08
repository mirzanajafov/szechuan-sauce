import { Injectable } from '@nestjs/common'
import type { ReservationStatus } from '@szechuan/contracts'
import type pg from 'pg'
import { Database, isUniqueViolation } from '../database/database.ts'
import type { PaymentStatus } from '../payments/payments.repository.ts'

export interface Reservation {
  id: string
  idempotencyKey: string
  status: ReservationStatus
  expiresAt: Date
  confirmedAt: Date | null
}

export interface ReservationWithSlot extends Reservation {
  slot: number | null
}

export interface ReservationRow {
  id: string
  idempotency_key: string
  status: ReservationStatus
  expires_at: Date
  confirmed_at: Date | null
}

export type PaidOutcome = 'confirmed' | 'too_late' | 'payment_gone'

export interface Cancelled extends ReservationWithSlot {
  dropId: number
}

export interface Expired {
  expired: number
  slots: number[]
}

export const unitsBack = 'units_back'

export function isSecondForAccount(error: unknown): boolean {
  return isUniqueViolation(error, 'reservations_one_per_account')
}

export function toReservation(row: ReservationRow): Reservation {
  return { id: row.id, idempotencyKey: row.idempotency_key, status: row.status, expiresAt: row.expires_at, confirmedAt: row.confirmed_at }
}

export async function selectForAccount(connection: pg.Pool | pg.PoolClient, dropId: number, accountId: string): Promise<ReservationWithSlot | undefined> {
  const { rows } = await connection.query<ReservationRow & { slot: number | null }>(
    'SELECT id, idempotency_key, status, expires_at, confirmed_at, slot FROM reservations WHERE drop_id = $1 AND account_id = $2',
    [dropId, accountId],
  )
  const row = rows[0]
  return row && { ...toReservation(row), slot: row.slot }
}

export interface NewHold {
  id: string
  dropId: number
  accountId: string
  idempotencyKey: string
  holdSeconds: number
  slot?: number
}

export async function insertHeld(client: pg.PoolClient, hold: NewHold): Promise<Reservation> {
  const { rows } = await client.query<ReservationRow>(
    `INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, slot, expires_at)
     VALUES ($1, $2, $3, $4, 'held', $6, clock_timestamp() + make_interval(secs => $5))
     RETURNING id, idempotency_key, status, expires_at, confirmed_at`,
    [hold.id, hold.dropId, hold.accountId, hold.idempotencyKey, hold.holdSeconds, hold.slot ?? null],
  )
  const row = rows[0]
  if (!row) throw new Error('inserting a reservation returned no row')
  return toReservation(row)
}

@Injectable()
export class ReservationsRepository {
  constructor(private readonly db: Database) {}

  findForAccount(dropId: number, accountId: string): Promise<Reservation | undefined> {
    return selectForAccount(this.db.pool, dropId, accountId)
  }

  async findOwned(id: string, accountId: string): Promise<Reservation | undefined> {
    const { rows } = await this.db.pool.query<ReservationRow>(
      'SELECT id, idempotency_key, status, expires_at, confirmed_at FROM reservations WHERE id = $1 AND account_id = $2',
      [id, accountId],
    )
    const row = rows[0]
    return row && toReservation(row)
  }

  confirmPaid(id: string, paymentId: string): Promise<PaidOutcome> {
    return this.db.transaction(async (client) => {
      const payment = await client.query<{ status: PaymentStatus }>('SELECT status FROM payments WHERE id = $1 FOR UPDATE', [paymentId])
      const status = payment.rows[0]?.status
      if (status !== 'pending') {
        if (status === 'failed') await client.query("UPDATE payments SET status = 'refunded', decided_at = clock_timestamp() WHERE id = $1", [paymentId])
        return 'payment_gone'
      }
      const confirmed = await client.query(
        `WITH c AS (SELECT clock_timestamp() AS now)
         UPDATE reservations r SET status = 'confirmed', confirmed_at = c.now
         FROM c
         WHERE r.id = $1 AND ${this.confirmableStatus()} AND r.expires_at > c.now`,
        [id],
      )
      const outcome = confirmed.rowCount === 1 ? 'confirmed' : 'too_late'
      await client.query('UPDATE payments SET status = $2, decided_at = clock_timestamp() WHERE id = $1', [
        paymentId,
        outcome === 'confirmed' ? 'succeeded' : 'refunded',
      ])
      return outcome
    })
  }

  protected confirmableStatus(): string {
    return "r.status = 'held'"
  }

  async cancel(id: string, accountId: string): Promise<Cancelled | undefined> {
    const { rows } = await this.db.pool.query<ReservationRow & { drop_id: string; slot: number | null }>(
      `WITH c AS (SELECT clock_timestamp() AS now), cancelled AS (
         UPDATE reservations r SET status = 'cancelled', released_at = c.now
         FROM c
         WHERE r.id = $1 AND r.account_id = $2 AND r.status = 'held' AND r.expires_at > c.now
         RETURNING r.id, r.drop_id, r.idempotency_key, r.status, r.slot, r.expires_at, r.confirmed_at
       ), given_back AS (
         UPDATE drop_stock SET available = available + 1, version = version + 1
         WHERE drop_id = (SELECT drop_id FROM cancelled)
       )
       SELECT id, drop_id, idempotency_key, status, slot, expires_at, confirmed_at FROM cancelled`,
      [id, accountId],
    )
    const row = rows[0]
    return row && { ...toReservation(row), dropId: Number(row.drop_id), slot: row.slot }
  }

  async announceUnitsBack(dropId: number): Promise<void> {
    await this.db.pool.query('SELECT pg_notify($1, $2)', [unitsBack, String(dropId)])
  }

  async expireDue(dropId: number, limit: number): Promise<Expired> {
    const { rows } = await this.db.pool.query<Expired>(
      `WITH c AS (SELECT clock_timestamp() AS now), due AS (
         SELECT r.id, c.now FROM reservations r CROSS JOIN c
         WHERE r.drop_id = $1 AND ${this.dueStatus()} AND r.expires_at <= c.now
         ORDER BY r.expires_at LIMIT $2
         FOR UPDATE OF r SKIP LOCKED
       ), expired AS (
         UPDATE reservations r SET status = 'expired', released_at = due.now
         FROM due WHERE r.id = due.id
         RETURNING r.id, r.slot
       ), given_back AS (
         UPDATE drop_stock SET available = available + (SELECT count(*) FROM expired), version = version + 1
         WHERE drop_id = $1 AND EXISTS (SELECT 1 FROM expired)
       )
       SELECT count(*)::int AS expired, coalesce(array_agg(slot) FILTER (WHERE slot IS NOT NULL), '{}') AS slots FROM expired`,
      [dropId, limit],
    )
    const [expired] = rows
    if (!expired) throw new Error(`expiring the holds of drop ${String(dropId)} returned no count`)
    return expired
  }

  protected dueStatus(): string {
    return "r.status = 'held'"
  }

  async dropsToSweep(): Promise<number[]> {
    const { rows } = await this.db.pool.query<{ id: string }>(
      `WITH c AS (SELECT clock_timestamp() AS now)
       SELECT d.id FROM drops d CROSS JOIN c
       WHERE EXISTS (SELECT 1 FROM reservations r WHERE r.drop_id = d.id AND r.status = 'held' AND r.expires_at <= c.now)
       ORDER BY d.id`,
    )
    return rows.map((row) => Number(row.id))
  }
}
