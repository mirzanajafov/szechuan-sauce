import { Injectable, Logger } from '@nestjs/common'
import pg from 'pg'
import { apiStatementTimeoutMs, orphanGraceMs } from '../config.ts'
import { Database, isConnectionEnding, isForeignKeyViolation, isUniqueViolation } from '../database/database.ts'
import { messageOf } from '../periodic.ts'
import { insertHeld, isSecondForAccount, type Reservation, type ReservationWithSlot, selectForAccount } from '../reservations/reservations.repository.ts'
import { type Claim, DropSlots, type Popped } from '../slots/drop-slots.ts'
import { notifyConflict } from '../slots/slots.repository.ts'
import type { GateOutcome, Purchase, PurchaseGate } from './purchase-gate.ts'

const reclaims = 3
const takeoverMarginMs = 1000
export const takeoverWithinMs = orphanGraceMs - apiStatementTimeoutMs - takeoverMarginMs

type SlotClaim = Extract<Claim, { slot: number }>

function isRefusedInsert(error: unknown): boolean {
  return (
    isSecondForAccount(error) || isUniqueViolation(error, 'reservations_one_holder_per_slot') || isForeignKeyViolation(error, 'reservations_drop_id_slot_fkey')
  )
}

function isNothingWritten(error: unknown): boolean {
  return error instanceof pg.DatabaseError && !isConnectionEnding(error)
}

function carries(reservation: ReservationWithSlot, slot: number): boolean {
  return (reservation.status === 'held' || reservation.status === 'confirmed') && reservation.slot === slot
}

@Injectable()
export class RedisGate implements PurchaseGate {
  private readonly logger = new Logger(RedisGate.name)

  constructor(
    private readonly db: Database,
    private readonly slots: DropSlots,
  ) {}

  async purchase(purchase: Purchase): Promise<GateOutcome> {
    const claim = await this.slots.claim(purchase.drop, purchase.accountId, purchase.idempotencyKey, takeoverWithinMs)
    if (claim.kind === 'not_loaded') return { kind: 'gave_up' }
    if (claim.kind === 'sold_out') return claim
    let client: pg.PoolClient
    try {
      client = await this.db.pool.connect()
    } catch (error) {
      if (claim.kind === 'claimed') await this.giveBackUnused(purchase, claim)
      throw error
    }
    const bookkeeping: Promise<void>[] = []
    try {
      const outcome = await this.hold(client, purchase, claim, bookkeeping)
      client.release()
      return outcome
    } catch (error) {
      client.release(isConnectionEnding(error))
      throw error
    } finally {
      await Promise.all(bookkeeping)
    }
  }

  private async hold(client: pg.PoolClient, purchase: Purchase, first: SlotClaim, bookkeeping: Promise<void>[]): Promise<GateOutcome> {
    const { drop, accountId, idempotencyKey } = purchase
    let claim = first
    for (let reclaim = 0; ; reclaim += 1) {
      const outcome =
        claim.kind === 'existing'
          ? await this.answerExisting(client, purchase, claim.slot, bookkeeping)
          : await this.insertPopped(client, purchase, claim, bookkeeping)
      if (outcome) return outcome
      await this.slots.forgetClaim(drop.id, accountId, claim)
      if (reclaim === reclaims) return { kind: 'gave_up' }
      const next = await this.slots.claim(drop, accountId, idempotencyKey, takeoverWithinMs)
      if (next.kind === 'not_loaded') return { kind: 'gave_up' }
      if (next.kind === 'sold_out') return next
      claim = next
    }
  }

  private async answerExisting(client: pg.PoolClient, purchase: Purchase, slot: number, bookkeeping: Promise<void>[]): Promise<GateOutcome | undefined> {
    const existing = await selectForAccount(client, purchase.drop.id, purchase.accountId)
    if (!existing) return undefined
    if (carries(existing, slot)) bookkeeping.push(this.settle(purchase, slot))
    return { kind: 'existing', reservation: existing }
  }

  private async insertPopped(client: pg.PoolClient, purchase: Purchase, popped: Popped, bookkeeping: Promise<void>[]): Promise<GateOutcome | undefined> {
    const { slot, stamp, resumed } = popped
    const deadline = resumed ? Math.min(purchase.deadline, stamp + orphanGraceMs - takeoverMarginMs) : purchase.deadline
    if (Date.now() + apiStatementTimeoutMs > deadline) {
      bookkeeping.push(this.giveBackUnused(purchase, popped))
      return { kind: 'gave_up' }
    }
    const reservation = await this.insert(client, purchase, slot).catch((error: unknown) => {
      if (isNothingWritten(error)) bookkeeping.push(this.giveBackUnused(purchase, popped))
      throw error
    })
    if (reservation) {
      bookkeeping.push(this.settle(purchase, slot))
      return { kind: 'created', reservation }
    }
    const holder = await selectForAccount(client, purchase.drop.id, purchase.accountId)
    if (holder) {
      if (carries(holder, slot)) {
        bookkeeping.push(this.settle(purchase, slot))
      } else {
        bookkeeping.push(this.returnPopped(purchase, popped))
        await this.repairable(notifyConflict(client, purchase.drop.id), 'wake the reconciler')
      }
      return { kind: 'existing', reservation: holder }
    }
    bookkeeping.push(this.settle(purchase, slot))
    await this.repairable(notifyConflict(client, purchase.drop.id), 'wake the reconciler')
    return undefined
  }

  private async insert(client: pg.PoolClient, purchase: Purchase, slot: number): Promise<Reservation | undefined> {
    const { drop, accountId, idempotencyKey, reservationId } = purchase
    try {
      return await insertHeld(client, { id: reservationId, dropId: drop.id, accountId, idempotencyKey, holdSeconds: drop.holdSeconds, slot })
    } catch (error) {
      if (isRefusedInsert(error)) return undefined
      throw error
    }
  }

  private settle({ drop }: Purchase, slot: number): Promise<void> {
    return this.repairable(this.slots.settle(drop.id, slot), 'settle a claim')
  }

  private returnPopped({ drop, accountId }: Purchase, popped: Popped): Promise<void> {
    return this.repairable(this.slots.returnPopped(drop.id, accountId, popped), 'give a slot back')
  }

  private async giveBackUnused({ drop, accountId }: Purchase, popped: Popped): Promise<void> {
    if (popped.resumed) return
    await this.repairable(this.slots.giveBackClaim(drop.id, accountId, popped), 'give an unused claim back')
  }

  private async repairable(write: Promise<void>, what: string): Promise<void> {
    try {
      await write
    } catch (error) {
      this.logger.warn(`could not ${what}, so Redis stays behind Postgres until the reconciler or the buyer's retry repairs it: ${messageOf(error)}`)
    }
  }
}
