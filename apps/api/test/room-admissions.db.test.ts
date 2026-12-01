import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { type DropConfig, DropsRepository } from '../src/drops/drops.repository.ts'
import { joinCapKey } from '../src/limits/rate-limits.ts'
import { roomKeys } from '../src/room/line-scripts.ts'
import { rebuildingMs, RoomAdmissions } from '../src/room/room-admissions.ts'
import { slotKeys } from '../src/slots/drop-slots.ts'
import { startWorker } from './support/apps.ts'
import { aDrop } from './support/builders.ts'
import { insertBuyers } from './support/fixtures.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'

let db: TestDatabase
let worker: NestFastifyApplication
let admissions: RoomAdmissions
let redis: Redis

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  worker = await startWorker(db)
  admissions = worker.get(RoomAdmissions)
  redis = worker.get(Redis)
  return () => worker.close()
})

async function aSellingRoom(stock: number, admissionRate: number, approach: DropConfig['approach'] = 'update'): Promise<number> {
  const dropId = await worker.get(DropsRepository).create(aDrop({ room: true, admissionRate, stock, approach }))
  await db.pool.query(`UPDATE drops SET status = 'selling' WHERE id = $1`, [dropId])
  onTestFinished(async () => {
    await db.pool.query(`UPDATE drops SET status = 'settled', ended_at = coalesce(ended_at, now()), settled_at = now() WHERE id = $1`, [dropId])
  })
  return dropId
}

async function lineUp(dropId: number, buyers: number): Promise<string[]> {
  const accounts = Array.from({ length: buyers }, (_, index) => `buyer-${String(index).padStart(3, '0')}`)
  await redis.zadd(roomKeys(dropId).line, ...accounts.flatMap((account, index) => [String((index + 1) / 1000), account]))
  return accounts
}

const outstanding = (dropId: number) => redis.zrange(roomKeys(dropId).outstanding, '0', '-1')
const cursorOf = (dropId: number) => redis.hgetall(roomKeys(dropId).cursor)
const availableOf = async (dropId: number) =>
  (await db.pool.query<{ available: number }>('SELECT available FROM drop_stock WHERE drop_id = $1', [dropId])).rows[0]?.available

async function lapseEveryAdmission(dropId: number): Promise<void> {
  const admitted = await outstanding(dropId)
  await redis.zadd(roomKeys(dropId).outstanding, 'XX', ...admitted.flatMap((account) => [String(Date.now() - 60_000), account]))
}

describe('the room controller', () => {
  it('admits by the rate and never past available minus outstanding, at every tick, and admits again as admissions lapse', async () => {
    const dropId = await aSellingRoom(3, 50)
    const accounts = await lineUp(dropId, 10)
    const now = Date.now()

    for (const at of [now, now + 100, now + 200, now + 300]) {
      await admissions.tick(at)
      expect(await redis.zcard(roomKeys(dropId).outstanding)).toBeLessThanOrEqual(3)
    }
    expect((await outstanding(dropId)).toSorted()).toEqual(accounts.slice(0, 3))
    expect(await cursorOf(dropId)).toEqual({ score: '0.003', member: 'buyer-002' })
    expect(await redis.hgetall(roomKeys(dropId).supply)).toEqual({ unheld: '3', live: '0', ended: '0' })

    await lapseEveryAdmission(dropId)
    await admissions.tick(now + 400)
    expect((await outstanding(dropId)).toSorted()).toEqual(accounts.slice(3, 6))
    expect(await cursorOf(dropId)).toEqual({ score: '0.006', member: 'buyer-005' })
  })

  it('carries the fraction of a rate below ten a second from tick to tick, so it admits at that rate on average', async () => {
    const dropId = await aSellingRoom(100, 25)
    await lineUp(dropId, 50)
    const now = Date.now()
    const counts: number[] = []
    for (let tick = 0; tick < 5; tick += 1) {
      const before = await redis.zcard(roomKeys(dropId).outstanding)
      await admissions.tick(now + tick * 100)
      counts.push((await redis.zcard(roomKeys(dropId).outstanding)) - before)
    }
    expect(counts).toEqual([0, 2, 3, 2, 3])
  })

  it('admits a join that landed at or below the cursor first, inside the same budget, so it never over-admits', async () => {
    const dropId = await aSellingRoom(2, 10)
    await lineUp(dropId, 5)
    const now = Date.now()
    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await cursorOf(dropId)).toEqual({ score: '0.001', member: 'buyer-000' })

    const { line, cursor, stragglers, arrivals } = roomKeys(dropId)
    await redis.joinLine(line, cursor, stragglers, joinCapKey(dropId, '127.0.0.1'), arrivals, '0.0005', 'late', String(Date.now() + 3_600_000), '0')
    expect(await redis.zrange(stragglers, '0', '-1')).toEqual(['late'])

    await admissions.tick(now + 200)
    expect((await outstanding(dropId)).toSorted()).toEqual(['buyer-000', 'late'])
    expect(await redis.zcard(stragglers)).toBe(0)
    expect(await cursorOf(dropId)).toEqual({ score: '0.001', member: 'buyer-000' })
  })

  it("writes the cursor's score to drops.room_cursor at most once a second, and not at all while the cursor stands still", async () => {
    const dropId = await aSellingRoom(100, 10)
    await lineUp(dropId, 10)
    const now = Date.now()
    const saves = vi.spyOn(worker.get(DropsRepository), 'saveRoomCursor')
    onTestFinished(() => {
      saves.mockRestore()
    })
    const saved = async () =>
      (await db.pool.query<{ room_cursor: number | null }>('SELECT room_cursor FROM drops WHERE id = $1', [dropId])).rows[0]?.room_cursor

    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await saved()).toBe(0.001)
    await admissions.tick(now + 600)
    expect(await cursorOf(dropId)).toMatchObject({ score: '0.006' })
    expect(await saved()).toBe(0.001)
    await admissions.tick(now + 1100)
    expect(await saved()).toBe(0.01)
    await admissions.tick(now + 2200)
    await admissions.tick(now + 3300)
    expect(saves.mock.calls.map(([, score]) => score)).toEqual([0.001, 0.01])
  })

  it.each(['before', 'after'] as const)('keeps outstanding within available when a hold commits and its buyer leaves %s the stock is read', async (when) => {
    const dropId = await aSellingRoom(3, 50)
    await lineUp(dropId, 10)
    const now = Date.now()
    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await redis.zcard(roomKeys(dropId).outstanding)).toBe(3)
    const drops = worker.get(DropsRepository)
    const read = drops.supplyOf.bind(drops)
    const holdCommits = async () => {
      await db.pool.query('UPDATE drop_stock SET available = available - 1 WHERE drop_id = $1', [dropId])
      await redis.zrem(roomKeys(dropId).outstanding, 'buyer-000')
    }
    const reads = vi.spyOn(drops, 'supplyOf').mockImplementation(async (id) => {
      if (when === 'before') await holdCommits()
      const supply = await read(id)
      if (when === 'after') await holdCommits()
      return supply
    })
    onTestFinished(() => {
      reads.mockRestore()
    })

    await admissions.tick(now + 200)

    expect(await redis.zcard(roomKeys(dropId).outstanding)).toBe(2)
    expect(await availableOf(dropId)).toBe(2)
  })

  it("keeps outstanding within a redis drop's free slots when a slot is claimed and its buyer leaves after outstanding was counted", async () => {
    const dropId = await aSellingRoom(3, 50, 'redis')
    const { free } = slotKeys(dropId)
    await redis.sadd(free, '1', '2', '3')
    onTestFinished(async () => {
      await redis.del(free)
    })
    await lineUp(dropId, 10)
    const now = Date.now()
    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await redis.zcard(roomKeys(dropId).outstanding)).toBe(3)
    const count = redis.countOutstanding.bind(redis)
    const counts = vi.spyOn(redis, 'countOutstanding').mockImplementation(async (key: string, graceMs: string) => {
      const counted = await count(key, graceMs)
      await redis.spop(free)
      await redis.zrem(roomKeys(dropId).outstanding, 'buyer-000')
      return counted
    })
    onTestFinished(() => {
      counts.mockRestore()
    })

    await admissions.tick(now + 200)

    expect(await redis.zcard(roomKeys(dropId).outstanding)).toBe(2)
    expect(await redis.scard(free)).toBe(2)
  })

  it("counts a redis drop's slot claimed by an admitted buyer once, not as gone and outstanding both, so the room admits the rest", async () => {
    const dropId = await aSellingRoom(3, 50, 'redis')
    const { free, pending } = slotKeys(dropId)
    const now = Date.now()
    await redis.sadd(free, '2', '3')
    await redis.zadd(pending, String(now), '1')
    onTestFinished(async () => {
      await redis.del(free, pending)
    })
    await redis.zadd(roomKeys(dropId).outstanding, String(now + 60_000), 'claiming', String(now + 60_000), 'not-yet-pressed')
    await lineUp(dropId, 10)

    await admissions.tick(now)
    await admissions.tick(now + 100)

    expect((await outstanding(dropId)).toSorted()).toEqual(['buyer-000', 'claiming', 'not-yet-pressed'])
  })

  it("admits nothing more when another keeper's admissions land between this keeper's count and its admitting", async () => {
    const dropId = await aSellingRoom(3, 50)
    await lineUp(dropId, 10)
    const keys = roomKeys(dropId)
    const expireAt = String(Date.now() + 3_600_000)
    const admitAfter = async (countedBefore: number) => {
      const reply = await redis.admitNext(keys.outstanding, keys.stragglers, keys.line, keys.cursor, '10000', '5', '3', String(countedBefore), expireAt, '')
      return reply[0] === 'admitted' ? reply[1] : reply[0]
    }
    const countedBefore = await redis.countOutstanding(keys.outstanding, '0')

    expect([await admitAfter(countedBefore), await admitAfter(countedBefore)]).toEqual([3, 0])
    expect(await redis.zcard(keys.outstanding)).toBe(3)
  })

  it('keeps counting an expired admission for as long as a purchase it started may take, then lets its place go', async () => {
    const dropId = await aSellingRoom(1, 50)
    await lineUp(dropId, 3)
    const { outstanding: admitted } = roomKeys(dropId)
    await redis.zadd(admitted, String(Date.now() - 2000), 'paying')
    const now = Date.now()
    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await outstanding(dropId)).toEqual(['paying'])

    await redis.zadd(admitted, 'XX', String(Date.now() - 60_000), 'paying')
    await admissions.tick(now + 200)
    expect(await outstanding(dropId)).toEqual(['buyer-000'])
  })

  it("reads nothing of a drop's supply on a tick that has no whole token to spend", async () => {
    const dropId = await aSellingRoom(100, 5)
    await lineUp(dropId, 3)
    const reads = vi.spyOn(worker.get(DropsRepository), 'supplyOf')
    onTestFinished(() => {
      reads.mockRestore()
    })
    const readsOfThisDrop = () => reads.mock.calls.filter(([id]) => id === dropId)
    const now = Date.now()

    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(readsOfThisDrop()).toHaveLength(0)
    await admissions.tick(now + 200)
    expect(readsOfThisDrop()).toHaveLength(1)
    expect(await outstanding(dropId)).toEqual(['buyer-000'])
  })

  it("records a redis drop's unit claimed in Redis but not yet held in Postgres as still to come, so the line never calls it sold out early", async () => {
    const dropId = await aSellingRoom(2, 50, 'redis')
    const now = Date.now()
    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await redis.hgetall(roomKeys(dropId).supply)).toEqual({ unheld: '2', live: '0', ended: '0' })

    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('a buyer was inserted')
    await db.pool.query(
      `INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at, slot) VALUES (gen_random_uuid(), $1, $2, 'key-00000001', 'held', now() + interval '1 minute', 1)`,
      [dropId, buyer.accountId],
    )
    await admissions.tick(now + 200)
    expect(await redis.hgetall(roomKeys(dropId).supply)).toEqual({ unheld: '1', live: '1', ended: '0' })
  })

  it('records the supply once more when a room drop ends early, marked ended, so the line can tell the rest the sold out is final', async () => {
    const dropId = await aSellingRoom(1, 50)
    const now = Date.now()
    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await redis.hgetall(roomKeys(dropId).supply)).toEqual({ unheld: '1', live: '0', ended: '0' })

    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('a buyer was inserted')
    await db.pool.query(
      `INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at, confirmed_at) VALUES (gen_random_uuid(), $1, $2, 'key-00000001', 'confirmed', now() + interval '1 minute', now())`,
      [dropId, buyer.accountId],
    )
    await db.pool.query(`UPDATE drops SET status = 'ended', ended_at = now() WHERE id = $1`, [dropId])
    await admissions.tick(now + 200)

    expect(await redis.hgetall(roomKeys(dropId).supply)).toEqual({ unheld: '0', live: '0', ended: '1' })
  })

  it("records the end of a drop that settled before a keeper saw it end, as after a takeover, while the drop's line keys live", async () => {
    const dropId = await aSellingRoom(1, 50)
    await db.pool.query(`UPDATE drops SET status = 'settled', ended_at = now(), settled_at = now() WHERE id = $1`, [dropId])
    await admissions.tick(Date.now())

    expect(await redis.hget(roomKeys(dropId).supply, 'ended')).toBe('1')
  })

  it('lets a settled drop go once its line keys have expired, so the keepers never walk the month of drops the demo keeps', async () => {
    const dropId = await aSellingRoom(1, 50)
    await db.pool.query(
      `UPDATE drops SET opens_at = now() - interval '13 minutes', starts_at = now() - interval '12 minutes', ends_at = now() - interval '11 minutes',
         status = 'settled', ended_at = now() - interval '11 minutes', settled_at = now() WHERE id = $1`,
      [dropId],
    )
    await admissions.tick(Date.now())

    expect(await redis.exists(roomKeys(dropId).supply)).toBe(0)
  })

  it('fails loudly for a drop that sells from drop_stock without a row there, instead of admitting nobody', async () => {
    const dropId = await aSellingRoom(3, 50)
    await db.pool.query('DELETE FROM drop_stock WHERE drop_id = $1', [dropId])
    const now = Date.now()
    await admissions.tick(now)

    await expect(admissions.tick(now + 100)).rejects.toThrow(`drop ${String(dropId)} sells from drop_stock but has no row there`)
  })

  it('never moves drops.room_cursor back', async () => {
    const dropId = await aSellingRoom(1, 10)
    const drops = worker.get(DropsRepository)
    await drops.saveRoomCursor(dropId, 0.5)
    await drops.saveRoomCursor(dropId, 0.3)

    expect((await db.pool.query<{ room_cursor: number }>('SELECT room_cursor FROM drops WHERE id = $1', [dropId])).rows[0]?.room_cursor).toBe(0.5)
  })

  it("admits every account tied on the cursor's score in turn, though a tick's budget cut between them", async () => {
    const dropId = await aSellingRoom(100, 20)
    await redis.zadd(roomKeys(dropId).line, '0.5', 'tied-a', '0.5', 'tied-b', '0.5', 'tied-c', '0.7', 'after')
    const now = Date.now()
    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await cursorOf(dropId)).toEqual({ score: '0.5', member: 'tied-b' })

    await admissions.tick(now + 200)

    expect((await outstanding(dropId)).toSorted()).toEqual(['after', 'tied-a', 'tied-b', 'tied-c'])
  })

  it('stops admitting when Redis lost its cursor, waits a full poll interval while the polls rebuild the line, then goes on from the score Postgres kept, that rank included', async () => {
    const dropId = await aSellingRoom(100, 10)
    const accounts = await lineUp(dropId, 10)
    await db.pool.query('UPDATE drops SET room_cursor = 0.003 WHERE id = $1', [dropId])
    const now = Date.now()

    await admissions.tick(now)
    await admissions.tick(now + 100)
    await admissions.tick(now + 100 + rebuildingMs - 1)
    expect(await redis.zcard(roomKeys(dropId).outstanding)).toBe(0)
    expect(await redis.exists(roomKeys(dropId).cursor)).toBe(0)

    await admissions.tick(now + 100 + rebuildingMs)
    expect((await outstanding(dropId)).toSorted()).toEqual(accounts.slice(2))
  })

  it('admits nobody before a drop sells or after it ends', async () => {
    const dropId = await aSellingRoom(5, 50)
    await lineUp(dropId, 5)
    await db.pool.query(`UPDATE drops SET status = 'open' WHERE id = $1`, [dropId])
    await admissions.tick(Date.now())
    await db.pool.query(`UPDATE drops SET status = 'ended', ended_at = now() WHERE id = $1`, [dropId])
    await admissions.tick(Date.now())
    expect(await redis.zcard(roomKeys(dropId).outstanding)).toBe(0)
  })
})
