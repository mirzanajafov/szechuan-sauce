import { Injectable } from '@nestjs/common'
import { Database } from '../../src/database/database.ts'
import type { PaymentStatus } from '../../src/payments/payments.repository.ts'
import { Releases } from '../../src/reservations/releases.ts'
import { type PaidOutcome, ReservationsRepository } from '../../src/reservations/reservations.repository.ts'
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
  protected override dueCondition(): string {
    return 'r.expires_at <= c.now'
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
        `WITH c AS (SELECT clock_timestamp() AS now)
         UPDATE reservations r SET status = 'confirmed', confirmed_at = c.now
         FROM c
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
