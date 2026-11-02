import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import type pg from 'pg'
import { longestPurchaseMs } from '../config.ts'
import { Database } from '../database/database.ts'
import { holdsMayStillCommit } from '../drops/drop-status.ts'
import { DropsRepository, type KeptDrop } from '../drops/drops.repository.ts'
import { messageOf, Periodic } from '../periodic.ts'
import { DropSlots } from './drop-slots.ts'
import { databaseNow, heldAmong, heldBetween, lockDrop, readForLoading, releasedBetween, slotConflicts } from './slots.repository.ts'

export const RECONCILE_TICK_MS = Symbol('RECONCILE_TICK_MS')

export const orphanGraceMs = longestPurchaseMs + 3000
export const slotChunk = 5000
const releaseMarginMs = 5000
const releaseSettleMs = 1000

interface Keeper {
  client: pg.Client
  owner: boolean
  lost: boolean
  compareWanted: boolean
  compareDueAt: Date | undefined
  lastPassAt: Date | undefined
}

function chunks<T>(items: readonly T[]): T[][] {
  return Array.from({ length: Math.ceil(items.length / slotChunk) }, (_, index) => items.slice(index * slotChunk, (index + 1) * slotChunk))
}

@Injectable()
export class SlotReconciler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic
  private readonly keepers = new Map<number, Keeper>()

  constructor(
    private readonly db: Database,
    private readonly drops: DropsRepository,
    private readonly slots: DropSlots,
    @Inject(RECONCILE_TICK_MS) tickMs: number,
  ) {
    this.periodic = new Periodic(SlotReconciler.name, 'reconciling the slots of redis drops', tickMs, () => this.tick())
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.periodic.stop()
    await Promise.all([...this.keepers.keys()].map((dropId) => this.letGo(dropId)))
  }

  async tick(): Promise<void> {
    const drops = await this.drops.redisDropsToKeep()
    const listed = new Set(drops.map((drop) => drop.id))
    for (const dropId of this.keepers.keys()) if (!listed.has(dropId)) await this.letGo(dropId)
    const failures: string[] = []
    for (const drop of drops) {
      try {
        const keeper = await this.keeperOf(drop.id)
        if (keeper.owner) await this.pass(drop, keeper)
      } catch (error) {
        const keeper = this.keepers.get(drop.id)
        if (!keeper || keeper.lost) await this.letGo(drop.id)
        failures.push(`drop ${String(drop.id)} (${messageOf(error)})`)
      }
    }
    if (failures.length > 0) throw new Error(`could not reconcile ${failures.join(', ')}`)
  }

  private async keeperOf(dropId: number): Promise<Keeper> {
    let keeper = this.keepers.get(dropId)
    if (keeper?.lost) {
      if (keeper.owner) throw new Error('the connection holding its lock ended')
      await this.letGo(dropId)
      keeper = undefined
    }
    keeper ??= await this.open(dropId)
    if (!keeper.owner) keeper.owner = await lockDrop(keeper.client, dropId)
    return keeper
  }

  private async open(dropId: number): Promise<Keeper> {
    const client = await this.db.connectAlone(`slots ${String(dropId)}`)
    const keeper: Keeper = { client, owner: false, lost: false, compareWanted: true, compareDueAt: undefined, lastPassAt: undefined }
    const lose = () => {
      keeper.lost = true
    }
    client.on('error', lose)
    client.on('end', lose)
    client.on('notification', (message) => {
      if (message.payload === String(dropId)) keeper.compareWanted = true
    })
    try {
      await client.query(`LISTEN ${slotConflicts}`)
    } catch (error) {
      await client.end().catch(() => undefined)
      throw error
    }
    this.keepers.set(dropId, keeper)
    return keeper
  }

  private async letGo(dropId: number): Promise<void> {
    const keeper = this.keepers.get(dropId)
    if (!keeper) return
    this.keepers.delete(dropId)
    keeper.lost = true
    await keeper.client.end().catch(() => undefined)
  }

  private async pass(drop: KeptDrop, keeper: Keeper): Promise<void> {
    const startedAt = await databaseNow(keeper.client)
    if (!(await this.slots.isLoaded(drop))) {
      await this.load(drop, keeper, startedAt)
    } else {
      if (drop.status === 'ended') await this.write(keeper, () => this.slots.markEnded(drop.id))
      await this.settleOrphans(drop, keeper)
      if (keeper.lastPassAt) await this.returnLost(drop, keeper, keeper.lastPassAt, startedAt)
      const settling = drop.status === 'ended' && !drop.hasLiveHolds && !holdsMayStillCommit(drop) && (await this.slots.pendingCount(drop.id)) === 0
      const compareDue = keeper.compareDueAt !== undefined && startedAt >= keeper.compareDueAt
      if (keeper.compareWanted || compareDue || settling) {
        if (compareDue) keeper.compareDueAt = undefined
        const changes = await this.compare(drop, keeper)
        if (settling && changes === 0) await this.drops.advance(drop.id, 'ended', 'settled', keeper.client)
      }
    }
    keeper.lastPassAt = startedAt
  }

  private async load(drop: KeptDrop, keeper: Keeper, startedAt: Date): Promise<void> {
    keeper.compareWanted = false
    await this.write(keeper, () => this.slots.clear(drop.id))
    const { ended } = await readForLoading(keeper.client, drop.id, (free, claims) =>
      this.write(keeper, async () => {
        if (free.length > 0) await this.slots.giveBack(drop.id, free)
        if (claims.size > 0) await this.slots.addClaims(drop.id, claims)
      }),
    )
    if (ended) await this.write(keeper, () => this.slots.markEnded(drop.id))
    await this.write(keeper, () => this.slots.markLoaded(drop))
    keeper.compareDueAt = new Date(startedAt.getTime() + longestPurchaseMs)
  }

  private async settleOrphans(drop: KeptDrop, keeper: Keeper): Promise<void> {
    const orphans = await this.slots.orphans(drop.id, orphanGraceMs)
    for (const slots of chunks(orphans.slots)) {
      const held = await heldAmong(keeper.client, drop.id, slots)
      await this.write(keeper, () => this.slots.settleOrphans(drop.id, { threshold: orphans.threshold, slots }, held))
    }
  }

  private async returnLost(drop: KeptDrop, keeper: Keeper, previousPassAt: Date, startedAt: Date): Promise<void> {
    const released = await releasedBetween(
      keeper.client,
      drop.id,
      new Date(previousPassAt.getTime() - releaseMarginMs),
      new Date(startedAt.getTime() - releaseSettleMs),
    )
    for (const slots of chunks(released)) {
      const missing = await this.slots.missingAmong(drop.id, slots)
      if (missing.length > 0) await this.giveBackFree(drop, keeper, missing, await heldAmong(keeper.client, drop.id, missing))
    }
  }

  private async compare(drop: KeptDrop, keeper: Keeper): Promise<number> {
    keeper.compareWanted = false
    try {
      let changes = 0
      for (let first = 1; first <= drop.stock; first += slotChunk) {
        const last = Math.min(first + slotChunk - 1, drop.stock)
        const missing = await this.slots.missingAmong(
          drop.id,
          Array.from({ length: last - first + 1 }, (_, index) => first + index),
        )
        const held = await heldBetween(keeper.client, drop.id, first, last)
        changes += await this.giveBackFree(drop, keeper, missing, new Set(held))
        if (held.length > 0) changes += await this.takeOutHeld(drop, keeper, held)
      }
      return changes
    } catch (error) {
      keeper.compareWanted = true
      throw error
    }
  }

  private async takeOutHeld(drop: KeptDrop, keeper: Keeper, held: readonly number[]): Promise<number> {
    const taken = await this.write(keeper, () => this.slots.takeOut(drop.id, held))
    if (taken.length === 0) return 0
    await this.giveBackFree(drop, keeper, taken, await heldAmong(keeper.client, drop.id, taken))
    return taken.length
  }

  private async giveBackFree(drop: KeptDrop, keeper: Keeper, missing: readonly number[], held: ReadonlySet<number>): Promise<number> {
    const free = missing.filter((slot) => !held.has(slot))
    return free.length > 0 ? this.write(keeper, () => this.slots.returnLost(drop.id, free)) : 0
  }

  private write<T>(keeper: Keeper, work: () => Promise<T>): Promise<T> {
    if (keeper.lost) throw new Error('the connection holding its lock ended')
    return work()
  }
}
