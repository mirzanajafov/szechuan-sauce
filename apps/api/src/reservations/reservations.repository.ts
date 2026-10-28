import { Injectable } from '@nestjs/common'
import type { ReservationStatus } from '@szechuan/contracts'
import pg from 'pg'
import { Database } from '../database/database.ts'

export interface Reservation {
  id: string
  idempotencyKey: string
  status: ReservationStatus
  expiresAt: Date
  confirmedAt: Date | null
}

export interface ReservationRow {
  id: string
  idempotency_key: string
  status: ReservationStatus
  expires_at: Date
  confirmed_at: Date | null
}

const uniqueViolation = '23505'

export function isSecondForAccount(error: unknown): boolean {
  return error instanceof pg.DatabaseError && error.code === uniqueViolation && error.constraint === 'reservations_one_per_account'
}

export function toReservation(row: ReservationRow): Reservation {
  return { id: row.id, idempotencyKey: row.idempotency_key, status: row.status, expiresAt: row.expires_at, confirmedAt: row.confirmed_at }
}

@Injectable()
export class ReservationsRepository {
  constructor(private readonly db: Database) {}

  async findForAccount(dropId: number, accountId: string): Promise<Reservation | undefined> {
    const { rows } = await this.db.pool.query<ReservationRow>(
      'SELECT id, idempotency_key, status, expires_at, confirmed_at FROM reservations WHERE drop_id = $1 AND account_id = $2',
      [dropId, accountId],
    )
    const row = rows[0]
    return row && toReservation(row)
  }
}
