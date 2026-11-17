import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { Redis } from 'ioredis'
import { Database } from '../database/database.ts'
import { type DropKeeper, DropKeepers, whileHeld } from '../drops/drop-keepers.ts'
import { DropsRepository, type RoomDropToAdmit } from '../drops/drops.repository.ts'
import { Periodic } from '../periodic.ts'
import { slotKeys } from '../slots/drop-slots.ts'
import { defineRoomScripts, roomKeys } from './line-scripts.ts'
import { expireAtOf } from './room-line.ts'

export const ROOM_TICK_MS = Symbol('ROOM_TICK_MS')
export const admitForMs = 10_000
export const rebuildingMs = 30_000
const cursorSavedEveryMs = 1000

interface Admitting {
  tokens: number
  lastTickAt: number | undefined
  cursorSavedAt: number
  rebuilding: { until: number; cursor: number } | undefined
}

@Injectable()
export class RoomAdmissions implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic
  private readonly keepers: DropKeepers<Admitting>

  constructor(
    db: Database,
    private readonly drops: DropsRepository,
    private readonly redis: Redis,
    @Inject(ROOM_TICK_MS) private readonly tickMs: number,
  ) {
    defineRoomScripts(redis)
    this.periodic = new Periodic(RoomAdmissions.name, 'admitting buyers from the room', tickMs, () => this.tick())
    this.keepers = new DropKeepers<Admitting>(db, {
      lock: 'room',
      fresh: () => ({ tokens: 0, lastTickAt: undefined, cursorSavedAt: 0, rebuilding: undefined }),
    })
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.periodic.stop()
    await this.keepers.letGoAll()
  }

  async tick(now = Date.now()): Promise<void> {
    const drops = await this.drops.roomDropsToAdmit()
    await this.keepers.keepOnly(new Set(drops.map((drop) => drop.id)))
    const failures: string[] = []
    for (const drop of drops) {
      const failure = await this.keepers.keep(drop.id, (keeper) => this.admit(drop, keeper, now))
      if (failure) failures.push(failure)
    }
    if (failures.length > 0) throw new Error(`could not admit from the room of ${failures.join(', ')}`)
  }

  private async admit(drop: RoomDropToAdmit, keeper: DropKeeper<Admitting>, now: number): Promise<void> {
    const elapsedMs = keeper.lastTickAt === undefined ? 0 : now - keeper.lastTickAt
    keeper.tokens = Math.min((drop.admissionRate * this.tickMs) / 1000 + 1, keeper.tokens + (drop.admissionRate * elapsedMs) / 1000)
    keeper.lastTickAt = now
    const { outstanding, stragglers, line, cursor, supply } = roomKeys(drop.id)
    const { rebuilding } = keeper
    if (rebuilding) {
      if (now < rebuilding.until) return
      await whileHeld(keeper, () => this.redis.set(cursor, String(rebuilding.cursor), 'NX'))
      keeper.rebuilding = undefined
    }
    const available = drop.available ?? (await this.redis.scard(slotKeys(drop.id).free))
    const reply = await whileHeld(keeper, () =>
      this.redis.admitNext(
        outstanding,
        stragglers,
        line,
        cursor,
        supply,
        String(now),
        String(admitForMs),
        String(Math.floor(keeper.tokens)),
        String(available),
        expireAtOf(drop),
        String(drop.liveHolds),
        drop.roomCursor === null ? '' : String(drop.roomCursor),
      ),
    )
    if (reply[0] === 'wiped') {
      if (drop.roomCursor !== null) keeper.rebuilding = { until: now + rebuildingMs, cursor: drop.roomCursor }
      return
    }
    keeper.tokens -= reply[1]
    if (now - keeper.cursorSavedAt < cursorSavedEveryMs) return
    const saved = await this.redis.get(cursor)
    if (saved === null) return
    await whileHeld(keeper, () => this.drops.saveRoomCursor(drop.id, Number(saved)))
    keeper.cursorSavedAt = now
  }
}
