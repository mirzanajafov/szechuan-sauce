import { Injectable } from '@nestjs/common'
import { Redis } from 'ioredis'
import { apiStatementTimeoutMs, claimOwnedMs } from '../config.ts'
import { defineSlotScripts } from './scripts.ts'
import type { LoadedClaim } from './slots.repository.ts'

export type Claim =
  | { kind: 'not_loaded' }
  | { kind: 'sold_out'; final: boolean }
  | { kind: 'claimed'; slot: number; stamp: number; resumed: false }
  | { kind: 'claimed'; slot: number; stamp: number; resumed: true; ownedUntil: number }
  | { kind: 'existing'; slot: number; stamp: number }

export type Popped = Extract<Claim, { kind: 'claimed' }>

export interface StampedSlot {
  slot: number
  stamp: number
}

export interface SlotDrop {
  id: number
  createdAt: Date
}

export interface Orphans {
  threshold: number
  slots: number[]
}

export interface SettledOrphans {
  givenBack: number
  foundHeld: number
}

export const slotsKeptAfterTheEndMs = 60 * 60_000

export function slotKeys(dropId: number) {
  const drop = `drop:${String(dropId)}`
  return { ready: `${drop}:ready`, free: `${drop}:free`, claims: `${drop}:claims`, pending: `${drop}:pending`, ended: `${drop}:ended` }
}

export function readyStamp(drop: SlotDrop): string {
  return String(drop.createdAt.getTime())
}

@Injectable()
export class DropSlots {
  constructor(private readonly redis: Redis) {
    defineSlotScripts(redis)
  }

  onReady(listener: () => void): () => void {
    this.redis.on('ready', listener)
    return () => {
      this.redis.off('ready', listener)
    }
  }

  async claim(drop: SlotDrop, accountId: string, idempotencyKey: string): Promise<Claim> {
    const keys = slotKeys(drop.id)
    const sentAt = Date.now()
    const reply = await this.redis.claimSlot(
      keys.ready,
      keys.claims,
      keys.ended,
      keys.free,
      keys.pending,
      accountId,
      readyStamp(drop),
      idempotencyKey,
      String(claimOwnedMs),
      String(apiStatementTimeoutMs),
    )
    switch (reply[0]) {
      case 'claimed':
        return { kind: 'claimed', slot: Number(reply[1]), stamp: reply[2], resumed: false }
      case 'taken_over':
        return { kind: 'claimed', slot: Number(reply[1]), stamp: reply[2], resumed: true, ownedUntil: sentAt + reply[3] }
      case 'existing':
        return { kind: 'existing', slot: Number(reply[1]), stamp: reply[2] }
      case 'ended':
        return { kind: 'sold_out', final: true }
      case 'sold_out':
        return { kind: 'sold_out', final: false }
      case 'not_loaded':
        return { kind: 'not_loaded' }
    }
  }

  async settle(dropId: number, slot: number): Promise<void> {
    await this.redis.zrem(slotKeys(dropId).pending, slot)
  }

  async giveBackClaim(dropId: number, accountId: string, { slot, stamp }: StampedSlot): Promise<void> {
    const keys = slotKeys(dropId)
    await this.redis.giveBackClaim(keys.free, keys.pending, keys.claims, accountId, String(slot), String(stamp))
  }

  async returnPopped(dropId: number, accountId: string, { slot, stamp }: StampedSlot): Promise<void> {
    const keys = slotKeys(dropId)
    await this.redis.returnPopped(keys.free, keys.pending, keys.claims, accountId, String(slot), String(stamp))
  }

  async forgetClaim(dropId: number, accountId: string, { slot, stamp }: StampedSlot): Promise<void> {
    await this.redis.forgetClaim(slotKeys(dropId).claims, accountId, String(slot), String(stamp))
  }

  async giveBack(dropId: number, slots: readonly number[]): Promise<void> {
    await this.redis.sadd(slotKeys(dropId).free, ...slots)
  }

  async markEnded(dropId: number): Promise<void> {
    await this.redis.set(slotKeys(dropId).ended, '1', 'KEEPTTL')
  }

  async expireAfterTheEnd(dropId: number, endsAt: Date): Promise<void> {
    const keys = slotKeys(dropId)
    await this.redis.expireSlots(keys.ready, keys.free, keys.claims, keys.pending, keys.ended, String(endsAt.getTime()), String(slotsKeptAfterTheEndMs))
  }

  async isLoaded(drop: SlotDrop): Promise<boolean> {
    return (await this.redis.get(slotKeys(drop.id).ready)) === readyStamp(drop)
  }

  async clear(dropId: number): Promise<void> {
    await this.redis.unlink(...Object.values(slotKeys(dropId)))
  }

  async addClaims(dropId: number, claims: ReadonlyMap<string, LoadedClaim>): Promise<void> {
    const values = new Map([...claims].map(([accountId, { slot, idempotencyKey }]) => [accountId, `${String(slot)} 0 ${idempotencyKey}`]))
    await this.redis.hset(slotKeys(dropId).claims, values)
  }

  async markLoaded(drop: SlotDrop): Promise<void> {
    await this.redis.set(slotKeys(drop.id).ready, readyStamp(drop))
  }

  async pendingCount(dropId: number): Promise<number> {
    return this.redis.zcard(slotKeys(dropId).pending)
  }

  async freeCount(dropId: number): Promise<number> {
    return this.redis.scard(slotKeys(dropId).free)
  }

  async unheldCount(dropId: number): Promise<number> {
    const { free, pending } = slotKeys(dropId)
    return this.redis.unheldCount(free, pending)
  }

  async orphans(dropId: number, graceMs: number): Promise<Orphans> {
    const [threshold, slots] = await this.redis.pendingBefore(slotKeys(dropId).pending, String(graceMs))
    return { threshold, slots: slots.map(Number) }
  }

  async settleOrphans(dropId: number, { threshold, slots }: Orphans, held: ReadonlySet<number>): Promise<SettledOrphans> {
    const keys = slotKeys(dropId)
    const [givenBack, foundHeld] = await this.redis.settleOrphans(
      keys.free,
      keys.pending,
      String(threshold),
      ...slots.flatMap((slot) => [String(slot), held.has(slot) ? 'held' : 'free']),
    )
    return { givenBack, foundHeld }
  }

  async returnLost(dropId: number, slots: readonly number[]): Promise<number> {
    const keys = slotKeys(dropId)
    return this.redis.returnLost(keys.free, keys.pending, ...slots.map(String))
  }

  async missingAmong(dropId: number, slots: readonly number[]): Promise<number[]> {
    const keys = slotKeys(dropId)
    return (await this.redis.missingAmong(keys.free, keys.pending, ...slots.map(String))).map(Number)
  }

  async missingBetween(dropId: number, first: number, last: number): Promise<number[]> {
    const keys = slotKeys(dropId)
    return (await this.redis.missingBetween(keys.free, keys.pending, String(first), String(last))).map(Number)
  }

  async takeOut(dropId: number, slots: readonly number[]): Promise<number[]> {
    return (await this.redis.takeOutFree(slotKeys(dropId).free, ...slots.map(String))).map(Number)
  }
}
