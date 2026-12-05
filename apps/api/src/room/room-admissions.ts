import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { Redis } from 'ioredis'
import { longestPurchaseMs } from '../config.ts'
import { Database } from '../database/database.ts'
import { type DropKeeper, DropKeepers, whileHeld } from '../drops/drop-keepers.ts'
import { type DropSupply, DropsRepository, type RoomDropToAdmit } from '../drops/drops.repository.ts'
import { Periodic } from '../periodic.ts'
import { DropSlots } from '../slots/drop-slots.ts'
import { defineRoomScripts, expireAtOf, roomKeys, roomKeysOutliveTheDropMs } from './line-scripts.ts'

export const ROOM_TICK_MS = Symbol('ROOM_TICK_MS')
export const admitForMs = 10_000
export const rebuildingMs = 30_000
export const countedAfterExpiryMs = longestPurchaseMs + 1000
const cursorSavedEveryMs = 1000

interface Admitting {
  tokens: number
  lastTickAt: number | undefined
  savedCursor: { at: number; score: number } | undefined
  supplyClosed: boolean
  rebuilding: { until: number; cursor: number } | undefined
}

@Injectable()
export class RoomAdmissions implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic
  private readonly keepers: DropKeepers<Admitting>

  constructor(
    db: Database,
    private readonly drops: DropsRepository,
    private readonly slots: DropSlots,
    private readonly redis: Redis,
    @Inject(ROOM_TICK_MS) private readonly tickMs: number,
  ) {
    defineRoomScripts(redis)
    this.periodic = new Periodic(RoomAdmissions.name, 'admitting buyers from the room', tickMs, () => this.tick())
    this.keepers = new DropKeepers<Admitting>(db, {
      lock: 'room',
      fresh: () => ({ tokens: 0, lastTickAt: undefined, savedCursor: undefined, supplyClosed: false, rebuilding: undefined }),
    })
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.periodic.stop()
    await this.keepers.letGoAll()
  }

  async tick(now = performance.now()): Promise<void> {
    const drops = await this.drops.roomDropsToAdmit(roomKeysOutliveTheDropMs)
    await this.keepers.keepOnly(new Set(drops.map((drop) => drop.id)))
    const failures: string[] = []
    for (const drop of drops) {
      const failure = await this.keepers.keep(drop.id, (keeper) => this.admit(drop, keeper, now))
      if (failure) failures.push(failure)
    }
    if (failures.length > 0) throw new Error(`could not admit from the room of ${failures.join(', ')}`)
  }

  private async admit(drop: RoomDropToAdmit, keeper: DropKeeper<Admitting>, now: number): Promise<void> {
    if (drop.ended) {
      await this.closeSupply(drop, keeper)
      return
    }
    const elapsedMs = keeper.lastTickAt === undefined ? 0 : now - keeper.lastTickAt
    keeper.tokens = Math.min((drop.admissionRate * this.tickMs) / 1000 + 1, keeper.tokens + (drop.admissionRate * elapsedMs) / 1000)
    keeper.lastTickAt = now
    const tokens = Math.floor(keeper.tokens)
    if (tokens < 1) return
    const { outstanding, stragglers, line, cursor } = roomKeys(drop.id)
    const { rebuilding } = keeper
    if (rebuilding) {
      if (now < rebuilding.until) return
      await whileHeld(keeper, () => this.redis.hsetnx(cursor, 'score', String(rebuilding.cursor)))
      keeper.rebuilding = undefined
    }
    const countedBefore = await whileHeld(keeper, () => this.redis.countOutstanding(outstanding, String(countedAfterExpiryMs)))
    const supply = await this.drops.supplyOf(drop.id)
    const available = drop.approach === 'redis' ? await this.slots.unheldCount(drop.id) : stockOf(drop, supply)
    await whileHeld(keeper, () => this.recordSupply(drop, supply))
    const reply = await whileHeld(keeper, () =>
      this.redis.admitNext(
        outstanding,
        stragglers,
        line,
        cursor,
        String(admitForMs),
        String(tokens),
        String(available),
        String(countedBefore),
        expireAtOf(drop),
        drop.roomCursor === null ? '' : String(drop.roomCursor),
      ),
    )
    if (reply[0] === 'wiped') {
      if (drop.roomCursor !== null) keeper.rebuilding = { until: now + rebuildingMs, cursor: drop.roomCursor }
      return
    }
    const [, admitted, cursorScore] = reply
    keeper.tokens -= admitted
    if (cursorScore === null) return
    const score = Number(cursorScore)
    const { savedCursor } = keeper
    if (savedCursor && (savedCursor.score === score || now - savedCursor.at < cursorSavedEveryMs)) return
    await whileHeld(keeper, () => this.drops.saveRoomCursor(drop.id, score))
    keeper.savedCursor = { at: now, score }
  }

  private async closeSupply(drop: RoomDropToAdmit, keeper: DropKeeper<Admitting>): Promise<void> {
    if (keeper.supplyClosed) return
    const supply = await this.drops.supplyOf(drop.id)
    await whileHeld(keeper, () => this.recordSupply(drop, supply))
    keeper.supplyClosed = true
  }

  private recordSupply(drop: RoomDropToAdmit, { stock, held, confirmed }: DropSupply): Promise<number> {
    const unheld = String(Math.max(0, stock - held - confirmed))
    return this.redis.recordSupply(roomKeys(drop.id).supply, unheld, String(held), drop.ended ? '1' : '0', expireAtOf(drop))
  }
}

function stockOf(drop: RoomDropToAdmit, { available }: DropSupply): number {
  if (available === null) throw new Error(`drop ${String(drop.id)} sells from drop_stock but has no row there`)
  return available
}
