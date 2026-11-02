import { Injectable } from '@nestjs/common'
import pg from 'pg'
import { apiStatementTimeoutMs } from '../config.ts'
import { Database, isForeignKeyViolation, isUniqueViolation } from '../database/database.ts'
import { insertHeld, isSecondForAccount, type Reservation, type ReservationRow, toReservation } from '../reservations/reservations.repository.ts'
import { type Claim, DropSlots } from '../slots/drop-slots.ts'
import type { GateOutcome, Purchase, PurchaseGate } from './purchase-gate.ts'

const reclaims = 3

type SlotClaim = Extract<Claim, { slot: number }>

interface Holding extends Reservation {
  slot: number | null
}

function isSlotRefused(error: unknown): boolean {
  return (
    isSecondForAccount(error) || isUniqueViolation(error, 'reservations_one_holder_per_slot') || isForeignKeyViolation(error, 'reservations_drop_id_slot_fkey')
  )
}

async function selectHolding(client: pg.PoolClient, dropId: number, accountId: string): Promise<Holding | undefined> {
  const { rows } = await client.query<ReservationRow & { slot: number | null }>(
    'SELECT id, idempotency_key, status, expires_at, confirmed_at, slot FROM reservations WHERE drop_id = $1 AND account_id = $2',
    [dropId, accountId],
  )
  const row = rows[0]
  return row && { ...toReservation(row), slot: row.slot }
}

@Injectable()
export class RedisGate implements PurchaseGate {
  constructor(
    private readonly db: Database,
    private readonly slots: DropSlots,
  ) {}

  async purchase(purchase: Purchase): Promise<GateOutcome> {
    const claim = await this.slots.claim(purchase.drop.id, purchase.accountId)
    if (claim.kind === 'not_loaded') return { kind: 'gave_up' }
    if (claim.kind === 'sold_out') return claim
    const client = await this.db.pool.connect().catch(async (error: unknown) => {
      await this.returnIfPopped(purchase.drop.id, claim)
      throw error
    })
    try {
      return await this.hold(client, purchase, claim)
    } finally {
      client.release()
    }
  }

  private async hold(client: pg.PoolClient, purchase: Purchase, first: SlotClaim): Promise<GateOutcome> {
    const { drop, accountId } = purchase
    let claim = first
    for (let reclaim = 0; ; reclaim += 1) {
      if (claim.kind === 'existing') {
        const holding = await selectHolding(client, drop.id, accountId)
        if (holding) return { kind: 'existing', reservation: holding }
      }
      if (Date.now() + apiStatementTimeoutMs > purchase.deadline) {
        await this.returnIfPopped(drop.id, claim)
        return { kind: 'gave_up' }
      }
      const reservation = await this.insert(client, purchase, claim)
      if (reservation) {
        await this.settleIfPopped(drop.id, claim)
        return { kind: 'created', reservation }
      }
      const winner = await selectHolding(client, drop.id, accountId)
      if (winner) {
        if (winner.slot === claim.slot) await this.settleIfPopped(drop.id, claim)
        else await this.returnIfPopped(drop.id, claim)
        return { kind: 'existing', reservation: winner }
      }
      await this.settleIfPopped(drop.id, claim)
      if (reclaim === reclaims) return { kind: 'gave_up' }
      const next = await this.slots.claim(drop.id, accountId, claim.slot)
      if (next.kind === 'not_loaded') return { kind: 'gave_up' }
      if (next.kind === 'sold_out') return next
      claim = next
    }
  }

  private async insert(
    client: pg.PoolClient,
    { drop, accountId, idempotencyKey, reservationId }: Purchase,
    claim: SlotClaim,
  ): Promise<Reservation | undefined> {
    try {
      return await insertHeld(client, { id: reservationId, dropId: drop.id, accountId, idempotencyKey, holdSeconds: drop.holdSeconds, slot: claim.slot })
    } catch (error) {
      if (isSlotRefused(error)) return undefined
      if (error instanceof pg.DatabaseError) await this.returnIfPopped(drop.id, claim)
      throw error
    }
  }

  private async settleIfPopped(dropId: number, claim: SlotClaim): Promise<void> {
    if (claim.kind === 'claimed') await this.slots.settle(dropId, claim.slot)
  }

  private async returnIfPopped(dropId: number, claim: SlotClaim): Promise<void> {
    if (claim.kind === 'claimed') await this.slots.returnPopped(dropId, claim.slot)
  }
}
