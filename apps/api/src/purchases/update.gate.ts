import { Injectable } from '@nestjs/common'
import { Database } from '../database/database.ts'
import { type ReservationRow, toReservation } from '../reservations/reservations.repository.ts'
import type { GateOutcome, Purchase, PurchaseGate } from './purchase-gate.ts'

type UpdateRow = (ReservationRow & { source: 'existing' | 'created' }) | { source: 'sold_out'; ended_at: Date | null }

@Injectable()
export class UpdateGate implements PurchaseGate {
  constructor(private readonly db: Database) {}

  async purchase({ drop, accountId, idempotencyKey, reservationId }: Purchase): Promise<GateOutcome> {
    const { rows } = await this.db.pool.query<UpdateRow>(
      `WITH existing AS (
         SELECT id, idempotency_key, status, expires_at, confirmed_at
         FROM reservations WHERE drop_id = $1 AND account_id = $2
       ), taken AS (
         UPDATE drop_stock SET available = available - 1
         WHERE drop_id = $1 AND available > 0 AND NOT EXISTS (SELECT 1 FROM existing)
         RETURNING drop_id
       ), created AS (
         INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
         SELECT $3::uuid, drop_id, $2, $4::text, 'held', clock_timestamp() + make_interval(secs => $5::int)
         FROM taken
         RETURNING id, idempotency_key, status, expires_at, confirmed_at
       )
       SELECT 'existing' AS source, existing.*, NULL::timestamptz AS ended_at FROM existing
       UNION ALL
       SELECT 'created', created.*, NULL FROM created
       UNION ALL
       SELECT 'sold_out', NULL, NULL, NULL, NULL, NULL, ended_at FROM drops
       WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM existing) AND NOT EXISTS (SELECT 1 FROM created)`,
      [drop.id, accountId, reservationId, idempotencyKey, drop.holdSeconds],
    )
    const row = rows[0]
    if (!row) throw new Error(`drop ${String(drop.id)} disappeared during a purchase`)
    return row.source === 'sold_out' ? { kind: 'sold_out', final: row.ended_at !== null } : { kind: row.source, reservation: toReservation(row) }
  }
}
