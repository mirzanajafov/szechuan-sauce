import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import type pg from 'pg'
import { Database } from '../database/database.ts'
import { holdsMayStillCommit } from '../drops/drop-status.ts'
import { DropsRepository, type KeptDrop } from '../drops/drops.repository.ts'
import { messageOf, Periodic } from '../periodic.ts'
import { DropSlots } from './drop-slots.ts'
import { databaseNow, heldAmong, heldBetween, lockDrop, readForLoading, releasedSince, slotConflicts } from './slots.repository.ts'

export const RECONCILE_TICK_MS = Symbol('RECONCILE_TICK_MS')

export const orphanGraceMs = 10_000
const releaseMarginMs = 5000
const compareChunk = 5000

interface Keeper {
  client: pg.Client
  owner: boolean
  lost: boolean
  compareWanted: boolean
  lastPassAt: Date | undefined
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
        await this.letGo(drop.id)
        failures.push(`drop ${String(drop.id)} (${messageOf(error)})`)
      }
    }
    if (failures.length > 0) throw new Error(`could not reconcile ${failures.join(', ')}`)
  }

  private async keeperOf(dropId: number): Promise<Keeper> {
    const known = this.keepers.get(dropId)
    if (known?.lost) throw new Error('the connection holding its lock ended')
    const keeper = known ?? (await this.open(dropId))
    if (!keeper.owner) keeper.owner = await lockDrop(keeper.client, dropId)
    return keeper
  }

  private async open(dropId: number): Promise<Keeper> {
    const client = await this.db.connectAlone(`slots ${String(dropId)}`)
    const keeper: Keeper = { client, owner: false, lost: false, compareWanted: true, lastPassAt: undefined }
    const lose = () => {
      keeper.lost = true
    }
    client.on('error', lose)
    client.on('end', lose)
    client.on('notification', (message) => {
      if (message.payload === String(dropId)) keeper.compareWanted = true
    })
    this.keepers.set(dropId, keeper)
    await client.query(`LISTEN ${slotConflicts}`)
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
      await this.load(drop, keeper)
    } else {
      await this.settleOrphans(drop, keeper)
      if (keeper.lastPassAt) await this.returnLost(drop, keeper, keeper.lastPassAt)
      const settling = drop.status === 'ended' && !holdsMayStillCommit(drop) && (await this.slots.pendingCount(drop.id)) === 0
      if (keeper.compareWanted || settling) {
        keeper.compareWanted = false
        const changes = await this.compare(drop, keeper)
        if (settling && changes === 0) await this.drops.advance(drop.id, 'ended', 'settled', keeper.client)
      }
    }
    if (drop.status === 'ended') await this.write(keeper, () => this.slots.markEnded(drop.id))
    keeper.lastPassAt = startedAt
  }

  private async load(drop: KeptDrop, keeper: Keeper): Promise<void> {
    await this.write(keeper, () => this.slots.clear(drop.id))
    await readForLoading(keeper.client, drop.id, (free, claims) =>
      this.write(keeper, async () => {
        if (free.length > 0) await this.slots.giveBack(drop.id, free)
        if (claims.size > 0) await this.slots.addClaims(drop.id, claims)
      }),
    )
    await this.write(keeper, () => this.slots.markLoaded(drop))
    keeper.compareWanted = false
  }

  private async settleOrphans(drop: KeptDrop, keeper: Keeper): Promise<void> {
    const orphans = await this.slots.orphans(drop.id, orphanGraceMs)
    if (orphans.slots.length === 0) return
    const held = await heldAmong(keeper.client, drop.id, orphans.slots)
    await this.write(keeper, () => this.slots.settleOrphans(drop.id, orphans, held))
  }

  private async returnLost(drop: KeptDrop, keeper: Keeper, previousPassAt: Date): Promise<void> {
    const released = await releasedSince(keeper.client, drop.id, new Date(previousPassAt.getTime() - releaseMarginMs))
    if (released.length > 0) await this.write(keeper, () => this.slots.returnLost(drop.id, released))
  }

  private async compare(drop: KeptDrop, keeper: Keeper): Promise<number> {
    let changes = 0
    for (let first = 1; first <= drop.stock; first += compareChunk) {
      const last = Math.min(first + compareChunk - 1, drop.stock)
      const held = await heldBetween(keeper.client, drop.id, first, last)
      changes += await this.write(keeper, () => this.slots.compare(drop.id, first, last, held))
    }
    return changes
  }

  private write<T>(keeper: Keeper, work: () => Promise<T>): Promise<T> {
    if (keeper.lost) throw new Error('the connection holding its lock ended')
    return work()
  }
}
