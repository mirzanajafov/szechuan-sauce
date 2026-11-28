import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { openingMarginMs, orphanGraceMs } from '../config.ts'
import { Database, databaseNow } from '../database/database.ts'
import { type DropKeeper, DropKeepers, whileHeld } from '../drops/drop-keepers.ts'
import { holdsMayStillCommit } from '../drops/drop-status.ts'
import { DropsRepository, type KeptDrop } from '../drops/drops.repository.ts'
import { Periodic } from '../periodic.ts'
import { DropSlots, type SettledOrphans } from './drop-slots.ts'
import { heldAmong, heldBetween, readForLoading, releasedBetween, slotChunk, slotConflicts } from './slots.repository.ts'

export const RECONCILE_TICK_MS = Symbol('RECONCILE_TICK_MS')

const releaseMarginMs = 5000
const releaseSettleMs = 1000

interface WallTime {
  count: number
  totalMs: number
  longestMs: number
  failed: number
}

interface Reconciling {
  compareWanted: boolean
  compareDueAt: Date | undefined
  lastPassAt: Date | undefined
  reconnected: boolean
  sinceLoad: boolean | undefined
  passes: WallTime
  loads: WallTime
  compares: WallTime
  orphans: SettledOrphans
  conflicts: number
}

type Keeper = DropKeeper<Reconciling>

const noWallTime = (): WallTime => ({ count: 0, totalMs: 0, longestMs: 0, failed: 0 })

async function timed<T>(wall: WallTime, work: () => Promise<T>): Promise<T> {
  const began = performance.now()
  const done = await work().catch((error: unknown) => {
    wall.failed += 1
    throw error
  })
  const took = performance.now() - began
  wall.count += 1
  wall.totalMs += took
  wall.longestMs = Math.max(wall.longestMs, took)
  return done
}

function settledLine(dropId: number, { sinceLoad, passes, loads, compares, orphans, conflicts }: Reconciling): string {
  const spent = (kind: string, { count, totalMs, longestMs, failed }: WallTime) =>
    `${kind} ${String(count)} in ${totalMs.toFixed(1)} ms, longest ${longestMs.toFixed(1)} ms, ${String(failed)} failed`
  const since = sinceLoad ? 'its load' : 'a later pass'
  const orphaned = `Orphans ${String(orphans.givenBack)} given back, ${String(orphans.foundHeld)} found held`
  return `the slots of drop ${String(dropId)} settled, kept since ${since}. Wall time: ${spent('passes', passes)}. ${spent('Loads', loads)}. ${spent('Compares', compares)}. ${orphaned}. Conflicts ${String(conflicts)}.`
}

function compareDueAfter(drop: KeptDrop, startedAt: Date): Date | undefined {
  const beforeOpening = startedAt.getTime() <= drop.startsAt.getTime() - openingMarginMs
  return beforeOpening ? undefined : new Date(startedAt.getTime() + orphanGraceMs)
}

function chunks<T>(items: readonly T[]): T[][] {
  return Array.from({ length: Math.ceil(items.length / slotChunk) }, (_, index) => items.slice(index * slotChunk, (index + 1) * slotChunk))
}

@Injectable()
export class SlotReconciler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SlotReconciler.name)
  private readonly periodic: Periodic
  private readonly keepers: DropKeepers<Reconciling>
  private readonly stopWatchingReconnects: () => void

  constructor(
    db: Database,
    private readonly drops: DropsRepository,
    private readonly slots: DropSlots,
    @Inject(RECONCILE_TICK_MS) tickMs: number,
  ) {
    this.periodic = new Periodic(SlotReconciler.name, 'reconciling the slots of redis drops', tickMs, () => this.tick())
    this.keepers = new DropKeepers<Reconciling>(db, {
      lock: 'slots',
      fresh: () => ({
        compareWanted: true,
        compareDueAt: undefined,
        lastPassAt: undefined,
        reconnected: false,
        sinceLoad: undefined,
        passes: noWallTime(),
        loads: noWallTime(),
        compares: noWallTime(),
        orphans: { givenBack: 0, foundHeld: 0 },
        conflicts: 0,
      }),
      notifications: {
        channel: slotConflicts,
        notified: (keeper) => {
          keeper.compareWanted = true
          if (keeper.owner) keeper.conflicts += 1
        },
      },
    })
    this.stopWatchingReconnects = slots.onReady(() => {
      this.keepers.each((keeper) => {
        keeper.compareWanted = true
        keeper.reconnected = true
      })
    })
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopWatchingReconnects()
    await this.periodic.stop()
    await this.keepers.letGoAll()
  }

  async tick(): Promise<void> {
    const drops = await this.drops.redisDropsToKeep()
    await this.keepers.keepOnly(new Set(drops.map((drop) => drop.id)))
    const failures: string[] = []
    for (const drop of drops) {
      const failure = await this.keepers.keep(drop.id, async (keeper) => {
        if (await timed(keeper.passes, () => this.pass(drop, keeper))) this.logger.log(settledLine(drop.id, keeper))
      })
      if (failure) failures.push(failure)
    }
    if (failures.length > 0) throw new Error(`could not reconcile ${failures.join(', ')}`)
  }

  private async pass(drop: KeptDrop, keeper: Keeper): Promise<boolean> {
    const startedAt = await databaseNow(keeper.client)
    if (keeper.reconnected) {
      keeper.reconnected = false
      keeper.compareDueAt = compareDueAfter(drop, startedAt)
    }
    const loaded = await this.slots.isLoaded(drop)
    keeper.sinceLoad ??= !loaded
    let settled = false
    if (!loaded) {
      await timed(keeper.loads, () => this.load(drop, keeper, startedAt))
    } else {
      if (drop.status === 'ended') await whileHeld(keeper, () => this.slots.markEnded(drop.id))
      await this.settleOrphans(drop, keeper)
      if (keeper.lastPassAt) await this.returnLost(drop, keeper, keeper.lastPassAt, startedAt)
      const settling = drop.status === 'ended' && !drop.hasLiveHolds && !holdsMayStillCommit(drop) && (await this.slots.pendingCount(drop.id)) === 0
      const compareDue = keeper.compareDueAt !== undefined && startedAt >= keeper.compareDueAt
      let changes = 0
      if (keeper.compareWanted || compareDue || settling) {
        if (compareDue) keeper.compareDueAt = undefined
        changes = await timed(keeper.compares, () => this.compare(drop, keeper))
      }
      if (drop.status === 'ended') await whileHeld(keeper, () => this.slots.expireAfterTheEnd(drop.id, drop.endsAt))
      settled = settling && changes === 0 && !keeper.compareWanted && (await this.drops.advance(drop.id, 'ended', 'settled', keeper.client))
    }
    keeper.lastPassAt = startedAt
    return settled
  }

  private async load(drop: KeptDrop, keeper: Keeper, startedAt: Date): Promise<void> {
    keeper.compareWanted = false
    await whileHeld(keeper, () => this.slots.clear(drop.id))
    const { ended } = await readForLoading(keeper.client, drop.id, (free, claims) =>
      whileHeld(keeper, async () => {
        if (free.length > 0) await this.slots.giveBack(drop.id, free)
        if (claims.size > 0) await this.slots.addClaims(drop.id, claims)
      }),
    )
    if (ended) await whileHeld(keeper, () => this.slots.markEnded(drop.id))
    await whileHeld(keeper, () => this.slots.markLoaded(drop))
    if (ended) await whileHeld(keeper, () => this.slots.expireAfterTheEnd(drop.id, drop.endsAt))
    keeper.compareDueAt = compareDueAfter(drop, startedAt)
  }

  private async settleOrphans(drop: KeptDrop, keeper: Keeper): Promise<void> {
    const orphans = await this.slots.orphans(drop.id, orphanGraceMs)
    for (const slots of chunks(orphans.slots)) {
      const held = await heldAmong(keeper.client, drop.id, slots)
      const settled = await whileHeld(keeper, () => this.slots.settleOrphans(drop.id, { threshold: orphans.threshold, slots }, held))
      keeper.orphans.givenBack += settled.givenBack
      keeper.orphans.foundHeld += settled.foundHeld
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
        const missing = await this.slots.missingBetween(drop.id, first, last)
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
    const taken = await whileHeld(keeper, () => this.slots.takeOut(drop.id, held))
    if (taken.length === 0) return 0
    await this.giveBackFree(drop, keeper, taken, await heldAmong(keeper.client, drop.id, taken))
    return taken.length
  }

  private async giveBackFree(drop: KeptDrop, keeper: Keeper, missing: readonly number[], held: ReadonlySet<number>): Promise<number> {
    const free = missing.filter((slot) => !held.has(slot))
    return free.length > 0 ? whileHeld(keeper, () => this.slots.returnLost(drop.id, free)) : 0
  }
}
