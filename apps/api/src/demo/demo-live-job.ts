import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import type { DemoLine, DemoLive } from '@szechuan/contracts'
import { Redis } from 'ioredis'
import { Database } from '../database/database.ts'
import { type DropKeeper, DropKeepers, whileHeld } from '../drops/drop-keepers.ts'
import { type DropSupply, DropsRepository } from '../drops/drops.repository.ts'
import { Periodic } from '../periodic.ts'
import { defineRoomScripts, roomKeys } from '../room/line-scripts.ts'
import { DropSlots } from '../slots/drop-slots.ts'
import { DemoDropsRepository, type LatestDemoDrop } from './demo-drops.repository.ts'
import { LiveSnapshots } from './live-snapshots.ts'

export const DEMO_TICK_MS = Symbol('DEMO_TICK_MS')

@Injectable()
export class DemoLiveJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic
  private readonly keepers: DropKeepers<object>

  constructor(
    db: Database,
    private readonly demoDrops: DemoDropsRepository,
    private readonly drops: DropsRepository,
    private readonly snapshots: LiveSnapshots,
    private readonly slots: DropSlots,
    private readonly redis: Redis,
    @Inject(DEMO_TICK_MS) tickMs: number,
  ) {
    defineRoomScripts(redis)
    this.periodic = new Periodic(DemoLiveJob.name, 'publishing the live state of the demo drop', tickMs, () => this.tick())
    this.keepers = new DropKeepers<object>(db, { lock: 'demo', fresh: () => ({}) })
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.periodic.stop()
    await this.keepers.letGoAll()
  }

  async tick(): Promise<void> {
    const latest = await this.demoDrops.latest()
    const published = latest && hasEnded(latest) ? await this.snapshots.live(latest.id) : null
    const drop = latest && stillToPublish(latest, published) ? latest : undefined
    await this.keepers.keepOnly(new Set(drop ? [drop.id] : []))
    if (!drop) return
    const failure = await this.keepers.keep(drop.id, (keeper) => this.publish(drop, published, keeper))
    if (failure) throw new Error(`could not publish the live state of ${failure}`)
  }

  private async publish(drop: LatestDemoDrop, published: DemoLive | null, keeper: DropKeeper<object>): Promise<void> {
    const supply = await this.drops.supplyOf(drop.id)
    const sellable = await this.sellableOf(drop, supply)
    const line = await this.lineOf(drop, published)
    const { stock, held, confirmed } = supply
    const oversold = Math.max(0, held + confirmed - stock)
    await whileHeld(keeper, () => this.snapshots.save({ dropId: drop.id, status: drop.status, sellable, held, confirmed, oversold, line }))
  }

  private async sellableOf(drop: LatestDemoDrop, { stock, available, held, confirmed, sells }: DropSupply): Promise<number> {
    if (hasEnded(drop)) return 0
    if (drop.approach === 'redis') return (await this.slots.isLoaded(drop)) ? this.slots.freeCount(drop.id) : stock - held - confirmed
    if (available === null) throw new Error(`drop ${String(drop.id)} sells from drop_stock but has no row there`)
    return sells ? available : 0
  }

  private async lineOf(drop: LatestDemoDrop, published: DemoLive | null): Promise<DemoLine | null> {
    if (!drop.room) return null
    const { line, cursor, stragglers } = roomKeys(drop.id)
    const [waiting, admitted] = await this.redis.lineCounts(line, cursor, stragglers)
    const joined = waiting + admitted
    return hasEnded(drop) && joined === 0 ? (published?.line ?? null) : { waiting, admitted }
  }
}

function hasEnded(drop: LatestDemoDrop): boolean {
  return drop.status === 'ended' || drop.status === 'settled'
}

function stillToPublish(drop: LatestDemoDrop, published: DemoLive | null): boolean {
  return drop.status !== 'settled' || published?.status !== 'settled'
}
