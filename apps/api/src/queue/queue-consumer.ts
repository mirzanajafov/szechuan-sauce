import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { Redis } from 'ioredis'
import { Database } from '../database/database.ts'
import { type DropKeeper, DropKeepers } from '../drops/drop-keepers.ts'
import { DropsRepository, type QueueDrop } from '../drops/drops.repository.ts'
import { messageOf, Periodic } from '../periodic.ts'
import { unitsBack } from '../reservations/reservations.repository.ts'
import { roomKeys } from '../room/line-scripts.ts'
import { QueueRepository } from './queue.repository.ts'

export const QUEUE_TICK_MS = Symbol('QUEUE_TICK_MS')
export const QUEUE_IDLE_MS = Symbol('QUEUE_IDLE_MS')

const listingEveryMs = 200
const heldAheadMs = 1000

interface Deciding {
  woken: boolean
  highestSeen: number
  lastBatchAt: number
}

@Injectable()
export class QueueConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic
  private readonly keepers: DropKeepers<Deciding>
  private listed: QueueDrop[] = []
  private listedAt = -Infinity

  constructor(
    db: Database,
    private readonly drops: DropsRepository,
    private readonly queue: QueueRepository,
    private readonly redis: Redis,
    @Inject(QUEUE_TICK_MS) tickMs: number,
    @Inject(QUEUE_IDLE_MS) private readonly idleMs: number,
  ) {
    this.periodic = new Periodic(QueueConsumer.name, 'deciding queued purchases', tickMs, () => this.tick())
    this.keepers = new DropKeepers<Deciding>(db, {
      lock: 'queue',
      fresh: () => ({ woken: false, highestSeen: 0, lastBatchAt: 0 }),
      notifications: {
        channel: unitsBack,
        notified: (keeper) => {
          keeper.woken = true
        },
      },
    })
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.periodic.stop()
    await this.keepers.letGoAll()
  }

  async tick(): Promise<void> {
    const failures: string[] = []
    const relisted = performance.now() - this.listedAt >= listingEveryMs
    if (relisted) {
      this.listedAt = performance.now()
      try {
        this.listed = await this.drops.queueDropsToDecide()
        await this.keepers.keepOnly(new Set(this.listed.map((drop) => drop.id)))
      } catch (error) {
        failures.push(`the listing (${messageOf(error)})`)
      }
    }
    for (const drop of this.listed) {
      const { id, startsAt } = drop
      if (Date.now() < startsAt.getTime() - heldAheadMs || (!relisted && !this.keepers.holds(id))) continue
      const failure = await this.keepers.keep(id, (keeper) => (Date.now() < startsAt.getTime() ? Promise.resolve() : this.decide(drop, keeper)))
      if (failure) failures.push(failure)
    }
    if (failures.length > 0) throw new Error(`could not decide queued purchases: ${failures.join(', ')}`)
  }

  private async decide({ id: dropId, room }: QueueDrop, keeper: DropKeeper<Deciding>): Promise<void> {
    const highest = await this.queue.highestPending(keeper.client, dropId)
    if (highest === undefined) {
      keeper.woken = false
      return
    }
    if (!keeper.woken && highest <= keeper.highestSeen && performance.now() - keeper.lastBatchAt < this.idleMs) return
    for (;;) {
      keeper.woken = false
      const batch = await this.queue.decideBatch(keeper.client, dropId).catch((error: unknown) => {
        keeper.woken = true
        throw error
      })
      keeper.lastBatchAt = performance.now()
      keeper.highestSeen = Math.max(keeper.highestSeen, batch.highestRead ?? 0)
      if (room && batch.decided.length > 0) await this.redis.zrem(roomKeys(dropId).outstanding, ...batch.decided)
      if (batch.decided.length === 0 || !batch.more) return
    }
  }
}
