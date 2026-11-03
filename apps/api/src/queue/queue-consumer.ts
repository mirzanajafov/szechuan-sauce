import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import type pg from 'pg'
import { Database } from '../database/database.ts'
import { DropsRepository, type QueueDrop } from '../drops/drops.repository.ts'
import { messageOf, Periodic } from '../periodic.ts'
import { unitsBack } from '../reservations/reservations.repository.ts'
import { QueueRepository } from './queue.repository.ts'

export const QUEUE_TICK_MS = Symbol('QUEUE_TICK_MS')
export const QUEUE_IDLE_MS = Symbol('QUEUE_IDLE_MS')

const listingEveryMs = 200

interface Keeper {
  client: pg.Client
  owner: boolean
  lost: boolean
  woken: boolean
  highestSeen: number
  lastBatchAt: number
}

@Injectable()
export class QueueConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic
  private readonly keepers = new Map<number, Keeper>()
  private listed: QueueDrop[] = []
  private listedAt = -Infinity

  constructor(
    private readonly db: Database,
    private readonly drops: DropsRepository,
    private readonly queue: QueueRepository,
    @Inject(QUEUE_TICK_MS) tickMs: number,
    @Inject(QUEUE_IDLE_MS) private readonly idleMs: number,
  ) {
    this.periodic = new Periodic(QueueConsumer.name, 'deciding queued purchases', tickMs, () => this.tick())
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.periodic.stop()
    await Promise.all([...this.keepers.keys()].map((dropId) => this.letGo(dropId)))
  }

  async tick(): Promise<void> {
    if (performance.now() - this.listedAt >= listingEveryMs) {
      this.listed = await this.drops.queueDropsToDecide()
      this.listedAt = performance.now()
      const ids = new Set(this.listed.map((drop) => drop.id))
      for (const dropId of this.keepers.keys()) if (!ids.has(dropId)) await this.letGo(dropId)
    }
    const failures: string[] = []
    for (const { id: dropId, startsAt } of this.listed) {
      if (Date.now() < startsAt.getTime()) continue
      try {
        const keeper = await this.keeperOf(dropId)
        if (keeper.owner) await this.decide(dropId, keeper)
      } catch (error) {
        const keeper = this.keepers.get(dropId)
        if (!keeper || keeper.lost) await this.letGo(dropId)
        failures.push(`drop ${String(dropId)} (${messageOf(error)})`)
      }
    }
    if (failures.length > 0) throw new Error(`could not decide the queue of ${failures.join(', ')}`)
  }

  private async decide(dropId: number, keeper: Keeper): Promise<void> {
    const highest = await this.queue.highestPending(keeper.client, dropId)
    if (highest === undefined) {
      keeper.woken = false
      return
    }
    if (!keeper.woken && highest <= keeper.highestSeen && performance.now() - keeper.lastBatchAt < this.idleMs) return
    keeper.woken = false
    for (;;) {
      const batch = await this.queue.decideBatch(keeper.client, dropId)
      keeper.lastBatchAt = performance.now()
      keeper.highestSeen = Math.max(keeper.highestSeen, batch.highestRead ?? 0)
      if (batch.decided === 0) return
    }
  }

  private async keeperOf(dropId: number): Promise<Keeper> {
    let keeper = this.keepers.get(dropId)
    if (keeper?.lost) {
      if (keeper.owner) throw new Error('the connection holding its lock ended')
      await this.letGo(dropId)
      keeper = undefined
    }
    keeper ??= await this.open(dropId)
    if (!keeper.owner) keeper.owner = await this.queue.lock(keeper.client, dropId)
    return keeper
  }

  private async open(dropId: number): Promise<Keeper> {
    const client = await this.db.connectAlone(`queue ${String(dropId)}`)
    const keeper: Keeper = { client, owner: false, lost: false, woken: false, highestSeen: 0, lastBatchAt: 0 }
    const lose = () => {
      keeper.lost = true
    }
    client.on('error', lose)
    client.on('end', lose)
    client.on('notification', (message) => {
      if (message.payload === String(dropId)) keeper.woken = true
    })
    try {
      await client.query(`LISTEN ${unitsBack}`)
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
}
