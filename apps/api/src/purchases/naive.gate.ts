import { Injectable } from '@nestjs/common'
import type pg from 'pg'
import { Database } from '../database/database.ts'
import { type ReservationRow, toReservation } from '../reservations/reservations.repository.ts'
import type { GateOutcome, Purchase, PurchaseGate } from './purchase-gate.ts'

@Injectable()
export class NaiveGate implements PurchaseGate {
  constructor(private readonly db: Database) {}

  async purchase(purchase: Purchase): Promise<GateOutcome> {
    const client = await this.db.pool.connect()
    try {
      await client.query('BEGIN')
      const outcome = await this.attempt(client, purchase)
      await client.query(outcome.kind === 'created' ? 'COMMIT' : 'ROLLBACK')
      return outcome
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }

  private async attempt(client: pg.PoolClient, { drop, accountId, idempotencyKey, reservationId, deadline }: Purchase): Promise<GateOutcome> {
    const existing = await client.query<ReservationRow>(
      'SELECT id, idempotency_key, status, expires_at, confirmed_at FROM reservations WHERE drop_id = $1 AND account_id = $2',
      [drop.id, accountId],
    )
    const [found] = existing.rows
    if (found) return { kind: 'existing', reservation: toReservation(found) }

    const stock = await client.query<{ available: number; ended_at: Date | null }>(
      'SELECT s.available, d.ended_at FROM drop_stock s JOIN drops d ON d.id = s.drop_id WHERE s.drop_id = $1',
      [drop.id],
    )
    const [read] = stock.rows
    if (!read) throw new Error(`drop ${String(drop.id)} has no stock row`)
    if (read.available === 0) return { kind: 'sold_out', final: read.ended_at !== null }

    await client.query('UPDATE drop_stock SET available = $2 WHERE drop_id = $1', [drop.id, read.available - 1])
    const created = await client.query<ReservationRow>(
      `INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
       VALUES ($1, $2, $3, $4, 'held', clock_timestamp() + make_interval(secs => $5))
       RETURNING id, idempotency_key, status, expires_at, confirmed_at`,
      [reservationId, drop.id, accountId, idempotencyKey, drop.holdSeconds],
    )
    const [reservation] = created.rows
    if (!reservation) throw new Error('inserting a reservation returned no row')
    if (Date.now() > deadline) return { kind: 'out_of_time' }
    return { kind: 'created', reservation: toReservation(reservation) }
  }
}
