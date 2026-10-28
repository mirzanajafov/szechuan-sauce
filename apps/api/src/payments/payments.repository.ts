import { randomUUID } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import { Database, isUniqueViolation } from '../database/database.ts'

export type PaymentStatus = 'pending' | 'succeeded' | 'failed' | 'refunded'

export const stalePaymentMs = 30_000

export function isPaymentTaken(error: unknown): boolean {
  return isUniqueViolation(error, 'payments_one_per_key') || isUniqueViolation(error, 'payments_one_live_per_reservation')
}

@Injectable()
export class PaymentsRepository {
  constructor(private readonly db: Database) {}

  async statusOf(reservationId: string, idempotencyKey: string): Promise<PaymentStatus | undefined> {
    const { rows } = await this.db.pool.query<{ status: PaymentStatus }>('SELECT status FROM payments WHERE reservation_id = $1 AND idempotency_key = $2', [
      reservationId,
      idempotencyKey,
    ])
    return rows[0]?.status
  }

  async liveStatusOf(reservationId: string): Promise<PaymentStatus | undefined> {
    const { rows } = await this.db.pool.query<{ status: PaymentStatus }>(
      "SELECT status FROM payments WHERE reservation_id = $1 AND status IN ('pending', 'succeeded')",
      [reservationId],
    )
    return rows[0]?.status
  }

  async start(reservationId: string, idempotencyKey: string): Promise<string> {
    const id = randomUUID()
    await this.db.pool.query("INSERT INTO payments (id, reservation_id, idempotency_key, status) VALUES ($1, $2, $3, 'pending')", [
      id,
      reservationId,
      idempotencyKey,
    ])
    return id
  }

  async fail(id: string): Promise<void> {
    await this.db.pool.query("UPDATE payments SET status = 'failed', decided_at = clock_timestamp() WHERE id = $1 AND status = 'pending'", [id])
  }

  async failStale(dropId: number): Promise<void> {
    await this.db.pool.query(
      `UPDATE payments p SET status = 'failed', decided_at = clock_timestamp()
       FROM reservations r
       WHERE r.id = p.reservation_id AND r.drop_id = $1 AND p.status = 'pending' AND p.created_at < clock_timestamp() - make_interval(secs => $2)`,
      [dropId, stalePaymentMs / 1000],
    )
  }
}
