import { setTimeout as delay } from 'node:timers/promises'
import { Injectable } from '@nestjs/common'
import type pg from 'pg'
import { apiStatementTimeoutMs } from '../config.ts'
import { Database } from '../database/database.ts'
import { type ReservationRow, selectForAccount, toReservation } from '../reservations/reservations.repository.ts'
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
        const taken = await this.take(client, purchase, read)
        if (taken) return taken
        if (attempt < attempts) await delay(Math.random() * Math.min(backoffCapMs, backoffBaseMs * 2 ** attempt))
      }
      return { kind: 'gave_up' }
    } finally {
      client.release()
    }
  }

  private async take(client: pg.PoolClient, { drop, accountId, idempotencyKey, reservationId }: Purchase, read: StockRead): Promise<GateOutcome | undefined> {
    const { rows } = await client.query<ReservationRow & { source: 'existing' | 'created' }>(
      `WITH existing AS (
         SELECT id, idempotency_key, status, expires_at, confirmed_at
         FROM reservations WHERE drop_id = $1 AND account_id = $2
       ), taken AS (
         UPDATE drop_stock SET available = available - 1, version = version + 1
         WHERE drop_id = $1 AND version = $6 AND NOT EXISTS (SELECT 1 FROM existing)
         RETURNING drop_id
       ), created AS (
         INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
         SELECT $3::uuid, drop_id, $2, $4::text, 'held', clock_timestamp() + make_interval(secs => $5::int)
         FROM taken
         RETURNING id, idempotency_key, status, expires_at, confirmed_at
       )
       SELECT 'existing' AS source, existing.* FROM existing
       UNION ALL
       SELECT 'created', created.* FROM created`,
      [drop.id, accountId, reservationId, idempotencyKey, drop.holdSeconds, read.version],
    )
    const row = rows[0]
    return row && { kind: row.source, reservation: toReservation(row) }
  }
}
