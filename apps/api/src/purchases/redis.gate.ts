import { Injectable, Logger } from '@nestjs/common'
import pg from 'pg'
import { apiStatementTimeoutMs } from '../config.ts'
import { Database, isForeignKeyViolation, isUniqueViolation } from '../database/database.ts'
import { messageOf } from '../periodic.ts'
import { insertHeld, isSecondForAccount, type Reservation, selectForAccount } from '../reservations/reservations.repository.ts'
import { type Claim, DropSlots } from '../slots/drop-slots.ts'
import type { GateOutcome, Purchase, PurchaseGate } from './purchase-gate.ts'

const reclaims = 3
const statementsPerAttempt = 2

type SlotClaim = Extract<Claim, { slot: number }>

function isSlotRefused(error: unknown): boolean {
  return (
    isSecondForAccount(error) || isUniqueViolation(error, 'reservations_one_holder_per_slot') || isForeignKeyViolation(error, 'reservations_drop_id_slot_fkey')
  )
}

@Injectable()
export class RedisGate implements PurchaseGate {
  private readonly logger = new Logger(RedisGate.name)

  constructor(
    private readonly db: Database,
    private readonly slots: DropSlots,
  ) {}

  async purchase(purchase: Purchase): Promise<GateOutcome> {
    const claim = await this.slots.claim(purchase.drop.id, purchase.accountId)
    if (claim.kind === 'not_loaded') return { kind: 'gave_up' }
    if (claim.kind === 'sold_out') return claim
    let client: pg.PoolClient
    try {
      client = await this.db.pool.connect()
    } catch (error) {
      await this.giveBackIfPopped(purchase, claim)
      throw error
    }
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
        const existing = await selectForAccount(client, drop.id, accountId)
        if (existing) return { kind: 'existing', reservation: existing }
      }
      if (Date.now() + statementsPerAttempt * apiStatementTimeoutMs > purchase.deadline) {
        await this.giveBackIfPopped(purchase, claim)
        return { kind: 'gave_up' }
      }
      const reservation = await this.insert(client, purchase, claim)
      if (reservation) {
        await this.settleIfPopped(purchase, claim)
        return { kind: 'created', reservation }
      }
      const winner = await selectForAccount(client, drop.id, accountId)
      if (winner) {
        await (winner.slot === claim.slot ? this.settleIfPopped(purchase, claim) : this.giveBackIfPopped(purchase, claim))
        return { kind: 'existing', reservation: winner }
      }
      await this.settleIfPopped(purchase, claim)
      if (reclaim === reclaims) return { kind: 'gave_up' }
      const next = await this.slots.claim(drop.id, accountId, claim.slot)
      if (next.kind === 'not_loaded') return { kind: 'gave_up' }
      if (next.kind === 'sold_out') return next
      claim = next
    }
  }

  private async insert(client: pg.PoolClient, purchase: Purchase, claim: SlotClaim): Promise<Reservation | undefined> {
    const { drop, accountId, idempotencyKey, reservationId } = purchase
    try {
      return await insertHeld(client, { id: reservationId, dropId: drop.id, accountId, idempotencyKey, holdSeconds: drop.holdSeconds, slot: claim.slot })
    } catch (error) {
      if (isSlotRefused(error)) return undefined
      if (error instanceof pg.DatabaseError) await this.giveBackIfPopped(purchase, claim)
      throw error
    }
  }

  private async settleIfPopped({ drop }: Purchase, claim: SlotClaim): Promise<void> {
    if (claim.kind === 'claimed')
      await this.leavingItToTheReconciler(this.slots.settle(drop.id, claim.slot), `settle slot ${String(claim.slot)} of drop ${String(drop.id)}`)
  }

  private async giveBackIfPopped({ drop, accountId }: Purchase, claim: SlotClaim): Promise<void> {
    if (claim.kind === 'claimed') {
      await this.leavingItToTheReconciler(
        this.slots.returnPopped(drop.id, accountId, claim.slot),
        `give slot ${String(claim.slot)} of drop ${String(drop.id)} back`,
      )
    }
  }

  private async leavingItToTheReconciler(work: Promise<void>, what: string): Promise<void> {
    try {
      await work
    } catch (error) {
      this.logger.warn(`could not ${what}, so its claim stays pending for the reconciler: ${messageOf(error)}`)
    }
  }
}
