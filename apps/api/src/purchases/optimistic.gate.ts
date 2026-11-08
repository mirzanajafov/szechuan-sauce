import { setTimeout as delay } from 'node:timers/promises'
import { Injectable } from '@nestjs/common'
import type pg from 'pg'
import { apiStatementTimeoutMs } from '../config.ts'
import { Database, isConnectionEnding } from '../database/database.ts'
import { type Reservation, type ReservationRow, selectForAccount, toReservation } from '../reservations/reservations.repository.ts'
import type { GateOutcome, Purchase, PurchaseGate } from './purchase-gate.ts'

const attempts = 8
const backoffBaseMs = 5
const backoffCapMs = 200
const statementsPerAttempt = 2

interface StockRead {
  available: number
  version: string
  ended_at: Date | null
}

@Injectable()
export class OptimisticGate implements PurchaseGate {
  constructor(private readonly db: Database) {}

  async purchase(purchase: Purchase): Promise<GateOutcome> {
    const client = await this.db.pool.connect()
    try {
      const outcome = await this.purchaseOn(client, purchase)
      client.release()
      return outcome
    } catch (error) {
      client.release(isConnectionEnding(error))
      throw error
    }
  }

  private async purchaseOn(client: pg.PoolClient, purchase: Purchase): Promise<GateOutcome> {
    const existing = await selectForAccount(client, purchase.drop.id, purchase.accountId)
    if (existing) return { kind: 'existing', reservation: existing }
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (Date.now() + statementsPerAttempt * apiStatementTimeoutMs > purchase.deadline) return { kind: 'gave_up' }
      const stock = await client.query<StockRead>(
        'SELECT s.available, s.version, d.ended_at FROM drop_stock s JOIN drops d ON d.id = s.drop_id WHERE s.drop_id = $1',
        [purchase.drop.id],
      )
      const [read] = stock.rows
      if (!read) throw new Error(`drop ${String(purchase.drop.id)} has no stock row`)
      if (read.available === 0) return { kind: 'sold_out', final: read.ended_at !== null }
      const reservation = await this.take(client, purchase, read)
      if (reservation) return { kind: 'created', reservation }
      if (attempt < attempts) await delay(Math.random() * Math.min(backoffCapMs, backoffBaseMs * 2 ** (attempt - 1)))
    }
    return { kind: 'gave_up' }
  }

  private async take(client: pg.PoolClient, { drop, accountId, idempotencyKey, reservationId }: Purchase, read: StockRead): Promise<Reservation | undefined> {
    const { rows } = await client.query<ReservationRow>(
      `WITH taken AS (
         UPDATE drop_stock SET available = available - 1, version = version + 1
         WHERE drop_id = $1 AND version = $6
         RETURNING drop_id
       )
       INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
       SELECT $3::uuid, drop_id, $2, $4::text, 'held', clock_timestamp() + make_interval(secs => $5::int)
       FROM taken
       RETURNING id, idempotency_key, status, expires_at, confirmed_at`,
      [drop.id, accountId, reservationId, idempotencyKey, drop.holdSeconds, read.version],
    )
    const row = rows[0]
    return row && toReservation(row)
  }
}
