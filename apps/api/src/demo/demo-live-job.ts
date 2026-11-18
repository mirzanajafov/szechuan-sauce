import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import type { DemoLine } from '@szechuan/contracts'
import { Redis } from 'ioredis'
import { Database } from '../database/database.ts'
import { type DropKeeper, DropKeepers, whileHeld } from '../drops/drop-keepers.ts'
import { Periodic } from '../periodic.ts'
import { defineRoomScripts, roomKeys } from '../room/line-scripts.ts'
import { DropSlots } from '../slots/drop-slots.ts'
import { type DemoCounts, type DemoDropRecord, DemoDropsRepository } from './demo-drops.repository.ts'
import { LiveSnapshots } from './live-snapshots.ts'

export const DEMO_TICK_MS = Symbol('DEMO_TICK_MS')

@Injectable()
export class DemoLiveJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic
  private readonly keepers: DropKeepers<object>

  constructor(
    db: Database,
    private readonly drops: DemoDropsRepository,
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
    const drops = await this.drops.unsettled()
    await this.keepers.keepOnly(new Set(drops.map((drop) => drop.id)))
    const failures: string[] = []
    for (const drop of drops) {
      const failure = await this.keepers.keep(drop.id, (keeper) => this.publish(drop, keeper))
      if (failure) failures.push(failure)
    }
    if (failures.length > 0) throw new Error(`could not publish the live state of ${failures.join(', ')}`)
  }

  private async publish(drop: DemoDropRecord, keeper: DropKeeper<object>): Promise<void> {
    const counts = await this.drops.countsOf(drop.id)
    const sellable = await this.sellableOf(drop, counts)
    const line = drop.room ? await this.lineOf(drop.id) : null
    const { status, held, confirmed } = counts
    const oversold = Math.max(0, held + confirmed - drop.stock)
    await whileHeld(keeper, () => this.snapshots.save({ dropId: drop.id, status, sellable, held, confirmed, oversold, line }))
  }

  private async sellableOf(drop: DemoDropRecord, { available }: DemoCounts): Promise<number> {
    if (drop.approach === 'redis') return this.slots.freeCount(drop.id)
    if (available === null) throw new Error(`drop ${String(drop.id)} sells from drop_stock but has no row there`)
    return available
  }

  private async lineOf(dropId: number): Promise<DemoLine> {
    const { line, cursor, stragglers } = roomKeys(dropId)
    const [waiting, admitted] = await this.redis.lineCounts(line, cursor, stragglers)
    return { waiting, admitted }
  }
}
