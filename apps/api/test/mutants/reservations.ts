import { Injectable } from '@nestjs/common'
import { Database } from '../../src/database/database.ts'
import type { PaymentStatus } from '../../src/payments/payments.repository.ts'
import { Releases } from '../../src/reservations/releases.ts'
import { type Expired, type PaidOutcome, ReservationsRepository } from '../../src/reservations/reservations.repository.ts'
import { DropSlots } from '../../src/slots/drop-slots.ts'

@Injectable()
export class ExpiresWithoutGivingBack extends Releases {
  constructor(
    private readonly repository: ReservationsRepository,
    slots: DropSlots,
  ) {
    super(repository, slots)
  }

  override async expireDue(dropId: number, limit: number): Promise<number> {
    return (await this.repository.expireDue(dropId, limit)).expired
  }
}

export class SweepsByDeadlineAlone extends ReservationsRepository {
  constructor(private readonly database: Database) {
    super(database)
  }

  override async expireDue(dropId: number, limit: number): Promise<Expired> {
    const { rows } = await this.database.pool.query<Expired>(
      `WITH c AS (
         SELECT clock_timestamp() AS now
       ), due AS (
         SELECT r.id FROM reservations r CROSS JOIN c
         WHERE r.drop_id = $1 AND r.expires_at <= c.now
         ORDER BY r.expires_at LIMIT $2
         FOR UPDATE OF r SKIP LOCKED
       ), expired AS (
         UPDATE reservations r SET status = 'expired', released_at = c.now
         FROM due CROSS JOIN c WHERE r.id = due.id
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
}

export class ConfirmsAnyStatus extends ReservationsRepository {
  constructor(private readonly database: Database) {
    super(database)
  }

  override confirmPaid(id: string, paymentId: string): Promise<PaidOutcome> {
    return this.database.transaction(async (client) => {
      const payment = await client.query<{ status: PaymentStatus }>('SELECT status FROM payments WHERE id = $1 FOR UPDATE', [paymentId])
      const status = payment.rows[0]?.status
      if (status !== 'pending') {
        if (status === 'failed') await client.query("UPDATE payments SET status = 'refunded', decided_at = clock_timestamp() WHERE id = $1", [paymentId])
        return 'payment_gone'
      }
      const confirmed = await client.query(
        `UPDATE reservations r SET status = 'confirmed', confirmed_at = c.now
         FROM (SELECT clock_timestamp() AS now) c
         WHERE r.id = $1 AND r.expires_at > c.now`,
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
}
