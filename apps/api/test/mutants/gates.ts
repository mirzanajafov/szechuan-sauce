import { Injectable } from '@nestjs/common'
import { Database } from '../../src/database/database.ts'
import { readExisting } from '../../src/purchases/holds.ts'
import type { GateOutcome, Purchase, PurchaseGate } from '../../src/purchases/purchase-gate.ts'
import { type ReservationRow, toReservation } from '../../src/reservations/reservations.repository.ts'

@Injectable()
export class InsertsWithoutStock implements PurchaseGate {
  constructor(private readonly db: Database) {}

  async purchase({ drop, accountId, idempotencyKey, reservationId }: Purchase): Promise<GateOutcome> {
    const { rows } = await this.db.pool.query<ReservationRow & { source: 'existing' | 'created' }>(
      `WITH existing AS (
         SELECT id, idempotency_key, status, expires_at, confirmed_at
         FROM reservations WHERE drop_id = $1 AND account_id = $2
       ), taken AS (
         UPDATE drop_stock SET available = available - 1
         WHERE drop_id = $1 AND available > 0 AND NOT EXISTS (SELECT 1 FROM existing)
         RETURNING drop_id
       ), created AS (
         INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
         SELECT $3::uuid, $1, $2, $4::text, 'held', clock_timestamp() + make_interval(secs => $5::int)
         WHERE NOT EXISTS (SELECT 1 FROM existing)
         RETURNING id, idempotency_key, status, expires_at, confirmed_at
       )
       SELECT 'existing' AS source, existing.* FROM existing
       UNION ALL
       SELECT 'created', created.* FROM created`,
      [drop.id, accountId, reservationId, idempotencyKey, drop.holdSeconds],
    )
    const row = rows[0]
    if (!row) throw new Error('the mutant inserted nothing')
    return { kind: row.source, reservation: toReservation(row) }
  }
}

@Injectable()
export class ForgetsTheAccount implements PurchaseGate {
  constructor(private readonly db: Database) {}

  async purchase({ drop, accountId, idempotencyKey, reservationId }: Purchase): Promise<GateOutcome> {
    const { rows } = await this.db.pool.query<ReservationRow & { ended_at?: Date | null }>(
      `WITH taken AS (
         UPDATE drop_stock SET available = available - 1 WHERE drop_id = $1 AND available > 0 RETURNING drop_id
       )
       INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
       SELECT $3::uuid, drop_id, $2, $4::text, 'held', clock_timestamp() + make_interval(secs => $5::int) FROM taken
       RETURNING id, idempotency_key, status, expires_at, confirmed_at`,
      [drop.id, accountId, reservationId, idempotencyKey, drop.holdSeconds],
    )
    const row = rows[0]
    return row ? { kind: 'created', reservation: toReservation(row) } : { kind: 'sold_out', final: false }
  }
}

@Injectable()
export class WritesBackWhatItRead implements PurchaseGate {
  constructor(private readonly db: Database) {}

  async purchase(purchase: Purchase): Promise<GateOutcome> {
    const { drop, accountId, idempotencyKey, reservationId } = purchase
    const client = await this.db.pool.connect()
    try {
      const existing = await readExisting(client, drop.id, accountId)
      if (existing) return { kind: 'existing', reservation: existing }
      const stock = await client.query<{ available: number }>('SELECT available FROM drop_stock WHERE drop_id = $1', [drop.id])
      const read = stock.rows[0]?.available ?? 0
      if (read === 0) return { kind: 'sold_out', final: false }
      const { rows } = await client.query<ReservationRow>(
        `WITH taken AS (
           UPDATE drop_stock SET available = $6, version = version + 1 WHERE drop_id = $1 RETURNING drop_id
         )
         INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
         SELECT $3::uuid, drop_id, $2, $4::text, 'held', clock_timestamp() + make_interval(secs => $5::int) FROM taken
         RETURNING id, idempotency_key, status, expires_at, confirmed_at`,
        [drop.id, accountId, reservationId, idempotencyKey, drop.holdSeconds, read - 1],
      )
      const row = rows[0]
      if (!row) throw new Error('the mutant inserted nothing')
      return { kind: 'created', reservation: toReservation(row) }
    } finally {
      client.release()
    }
  }
}
