import { Injectable, Logger } from '@nestjs/common'
import pg from 'pg'
import { apiStatementTimeoutMs } from '../config.ts'
import { Database, isForeignKeyViolation, isUniqueViolation } from '../database/database.ts'
import { messageOf } from '../periodic.ts'
import { insertHeld, isSecondForAccount, type Reservation, type ReservationWithSlot, selectForAccount } from '../reservations/reservations.repository.ts'
import { type Claim, DropSlots } from '../slots/drop-slots.ts'
import { notifyConflict } from '../slots/slots.repository.ts'
import type { GateOutcome, Purchase, PurchaseGate } from './purchase-gate.ts'

const reclaims = 3
const connectionEndingCodes = ['57P', '08']

type SlotClaim = Extract<Claim, { slot: number }>

function isRefusedInsert(error: unknown): boolean {
  return (
    isSecondForAccount(error) || isUniqueViolation(error, 'reservations_one_holder_per_slot') || isForeignKeyViolation(error, 'reservations_drop_id_slot_fkey')
  )
}

function isConnectionEnding(error: unknown): boolean {
  return error instanceof pg.DatabaseError && connectionEndingCodes.some((prefix) => error.code?.startsWith(prefix))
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
    const claim = await this.slots.claim(purchase.drop, purchase.accountId)
    if (claim.kind === 'not_loaded') return { kind: 'gave_up' }
    if (claim.kind === 'sold_out') return claim
    let client: pg.PoolClient
    try {
      client = await this.db.pool.connect()
    } catch (error) {
      await this.returnUnused(purchase, claim)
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
    const { drop, accountId } = purchase
    let claim = first
    for (let reclaim = 0; ; reclaim += 1) {
      if (claim.kind === 'existing') {
        const existing = await selectForAccount(client, drop.id, accountId)
        if (existing) {
          if (carries(existing, claim.slot)) bookkeeping.push(this.settle(purchase, claim))
          return { kind: 'existing', reservation: existing }
        }
      }
      if (Date.now() + apiStatementTimeoutMs > purchase.deadline) {
        bookkeeping.push(this.returnUnused(purchase, claim))
        return { kind: 'gave_up' }
      }
      const reservation = await this.insert(client, purchase, claim).catch((error: unknown) => {
        if (isNothingWritten(error)) bookkeeping.push(this.returnUnused(purchase, claim))
        throw error
      })
      if (reservation) {
        bookkeeping.push(this.settle(purchase, claim))
        return { kind: 'created', reservation }
      }
      const holder = await selectForAccount(client, drop.id, accountId)
      if (holder) {
        bookkeeping.push(carries(holder, claim.slot) ? this.settle(purchase, claim) : this.returnPopped(purchase, claim))
        return { kind: 'existing', reservation: holder }
      }
      bookkeeping.push(this.settle(purchase, claim))
      await this.repairable(notifyConflict(client, drop.id), 'wake the reconciler')
      await this.slots.forgetClaim(drop.id, accountId, claim.slot)
      if (reclaim === reclaims) return { kind: 'gave_up' }
      const next = await this.slots.claim(drop, accountId)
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
      if (isRefusedInsert(error)) return undefined
      throw error
    }
  }

  private settle({ drop }: Purchase, claim: SlotClaim): Promise<void> {
    return this.repairable(this.slots.settle(drop.id, claim.slot), 'settle a claim')
  }

  private returnPopped({ drop }: Purchase, claim: SlotClaim): Promise<void> {
    return claim.kind === 'claimed' ? this.repairable(this.slots.returnPopped(drop.id, claim.slot), 'give a slot back') : Promise.resolve()
  }

  private async returnUnused(purchase: Purchase, claim: SlotClaim): Promise<void> {
    if (claim.kind !== 'claimed') return
    await Promise.all([
      this.returnPopped(purchase, claim),
      this.repairable(this.slots.forgetClaim(purchase.drop.id, purchase.accountId, claim.slot), 'forget a claim'),
    ])
  }

  private async repairable(write: Promise<void>, what: string): Promise<void> {
    try {
      await write
    } catch (error) {
      this.logger.warn(`could not ${what}, so Redis stays behind Postgres until the reconciler or the buyer's retry repairs it: ${messageOf(error)}`)
    }
  }
}
