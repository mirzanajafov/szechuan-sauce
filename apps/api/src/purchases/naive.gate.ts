import { Injectable } from '@nestjs/common'
import type pg from 'pg'
import { Database } from '../database/database.ts'
import { insertHeld, selectForAccount } from '../reservations/reservations.repository.ts'
import type { GateOutcome, Purchase, PurchaseGate } from './purchase-gate.ts'

@Injectable()
export class NaiveGate implements PurchaseGate {
  constructor(private readonly db: Database) {}

  purchase(purchase: Purchase): Promise<GateOutcome> {
    return this.db.transaction(
      (client) => this.attempt(client, purchase),
      (outcome) => outcome.kind === 'created',
    )
  }

  private async attempt(client: pg.PoolClient, purchase: Purchase): Promise<GateOutcome> {
    const { drop, accountId, idempotencyKey, reservationId, deadline } = purchase
    const existing = await selectForAccount(client, drop.id, accountId)
    if (existing) return { kind: 'existing', reservation: existing }

    const stock = await client.query<{ available: number; ended_at: Date | null }>(
      'SELECT s.available, d.ended_at FROM drop_stock s JOIN drops d ON d.id = s.drop_id WHERE s.drop_id = $1',
      [drop.id],
    )
    const [read] = stock.rows
    if (!read) throw new Error(`drop ${String(drop.id)} has no stock row`)
    if (read.available === 0) return { kind: 'sold_out', final: read.ended_at !== null }

    await client.query('UPDATE drop_stock SET available = $2 WHERE drop_id = $1', [drop.id, read.available - 1])
    const reservation = await insertHeld(client, { id: reservationId, dropId: drop.id, accountId, idempotencyKey, holdSeconds: drop.holdSeconds })
    if (Date.now() > deadline) return { kind: 'gave_up' }
    return { kind: 'created', reservation }
  }
}
