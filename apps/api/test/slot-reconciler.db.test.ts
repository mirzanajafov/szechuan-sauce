import { setTimeout as delay } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { createApp } from '../src/bootstrap.ts'
import { Database } from '../src/database/database.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { slotKeys } from '../src/slots/drop-slots.ts'
import { orphanGraceMs, SlotReconciler } from '../src/slots/slot-reconciler.ts'
import { slotConflicts } from '../src/slots/slots.repository.ts'
import { WorkerModule } from '../src/worker.module.ts'
import { aDrop, workerConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertReservation } from './support/fixtures.ts'
import { freeSlots, pendingSlots, slotDrop } from './support/slots.ts'

let db: TestDatabase
let worker: NestFastifyApplication
let reconciler: SlotReconciler
let redis: Redis

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  worker = await startWorker()
  reconciler = worker.get(SlotReconciler)
  redis = worker.get(Redis)
  return () => worker.close()
})

async function startWorker(): Promise<NestFastifyApplication> {
  const started = await createApp(WorkerModule.register(workerConfig(db.url)))
  await started.init()
  return started
}

async function aRedisDrop(stock: number): Promise<number> {
  return worker.get(DropsRepository).create(aDrop({ approach: 'redis', stock }))
}

async function aLoadedDrop(stock: number): Promise<number> {
  const dropId = await aRedisDrop(stock)
  await reconciler.tick()
  return dropId
}

async function endDrop(dropId: number, endedAgoMs: number): Promise<void> {
  await db.pool.query(`UPDATE drops SET status = 'ended', ended_at = clock_timestamp() - make_interval(secs => $2::float / 1000) WHERE id = $1`, [
    dropId,
    endedAgoMs,
  ])
}

async function statusOf(dropId: number): Promise<string | undefined> {
  return (await worker.get(DropsRepository).find(dropId))?.status
}

async function popped(dropId: number, slot: number, agoMs: number): Promise<void> {
  const [seconds, micros] = await redis.time()
  const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)
  await redis
    .multi()
    .srem(slotKeys(dropId).free, slot)
    .zadd(slotKeys(dropId).pending, now - agoMs, slot)
    .exec()
}

async function heldOutsideRedis(dropId: number, slot: number): Promise<void> {
  await insertReservation(db.pool, { dropId, slot })
  await redis.srem(slotKeys(dropId).free, slot)
}

async function untilNotified(dropId: number): Promise<void> {
  await db.pool.query('SELECT pg_notify($1, $2)', [slotConflicts, String(dropId)])
  await delay(100)
}

describe('loading a redis drop', () => {
  it('writes every slot no live hold carries into the free set, a claim for every reservation, and ready last', async () => {
    const dropId = await aRedisDrop(5)
    await insertReservation(db.pool, { dropId, slot: 1 })
    await insertReservation(db.pool, { dropId, slot: 2, status: 'confirmed', confirmedAfter: '1 second' })
    await insertReservation(db.pool, { dropId, slot: 3, status: 'expired' })

    await reconciler.tick()

    const { rows } = await db.pool.query<{ account_id: string; slot: number }>('SELECT account_id, slot FROM reservations WHERE drop_id = $1', [dropId])
    expect(await freeSlots(redis, dropId)).toEqual([3, 4, 5])
    expect(await redis.hgetall(slotKeys(dropId).claims)).toEqual(Object.fromEntries(rows.map((row) => [row.account_id, String(row.slot)])))
    expect(await redis.get(slotKeys(dropId).ready)).toBe(String((await slotDrop(db.pool, dropId)).createdAt.getTime()))
    expect(await redis.exists(slotKeys(dropId).ended)).toBe(0)
  })

  it('loads a wiped drop again', async () => {
    const dropId = await aLoadedDrop(3)
    await insertReservation(db.pool, { dropId, slot: 2 })
    await redis.unlink(...Object.values(slotKeys(dropId)))

    await reconciler.tick()

    expect(await freeSlots(redis, dropId)).toEqual([1, 3])
  })

  it('replaces the keys an older drop with the same id left behind', async () => {
    const dropId = await aRedisDrop(2)
    const keys = slotKeys(dropId)
    await redis.multi().set(keys.ready, '1').sadd(keys.free, 9).hset(keys.claims, 'someone', '9').set(keys.ended, '1').exec()

    await reconciler.tick()

    expect(await freeSlots(redis, dropId)).toEqual([1, 2])
    expect(await redis.hgetall(keys.claims)).toEqual({})
    expect(await redis.exists(keys.ended)).toBe(0)
  })
})

describe("the reconciler's steady pass", () => {
  it('settles a claim older than the grace by what Postgres says: a free slot goes back, a held one only leaves pending', async () => {
    const dropId = await aLoadedDrop(3)
    await popped(dropId, 1, orphanGraceMs + 1000)
    await popped(dropId, 2, orphanGraceMs + 1000)
    await insertReservation(db.pool, { dropId, slot: 2 })

    await reconciler.tick()

    expect(await freeSlots(redis, dropId)).toEqual([1, 3])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('leaves a claim younger than the grace alone, so an insert that waited 9 s can still commit', async () => {
    const dropId = await aLoadedDrop(2)
    await popped(dropId, 1, 9000)

    await reconciler.tick()

    expect(await freeSlots(redis, dropId)).toEqual([2])
    expect(await pendingSlots(redis, dropId)).toEqual([1])
  })

  it('gives back a released slot whose give-back was lost, on the next pass', async () => {
    const dropId = await aLoadedDrop(3)
    await reconciler.tick()
    await redis.srem(slotKeys(dropId).free, 2)
    await insertReservation(db.pool, { dropId, slot: 2, status: 'cancelled' })

    await reconciler.tick()

    expect(await freeSlots(redis, dropId)).toEqual([1, 2, 3])
  })

  it('leaves a released slot alone when a buyer has already popped it again', async () => {
    const dropId = await aLoadedDrop(2)
    await reconciler.tick()
    await insertReservation(db.pool, { dropId, slot: 1, status: 'cancelled' })
    await popped(dropId, 1, 0)

    await reconciler.tick()

    expect(await freeSlots(redis, dropId)).toEqual([2])
  })

  it('writes the ended flag on every pass once the drop has ended, in case the drop job lost its write', async () => {
    const dropId = await aLoadedDrop(1)
    await endDrop(dropId, 0)

    await reconciler.tick()

    expect(await redis.exists(slotKeys(dropId).ended)).toBe(1)
  })
})

describe("the reconciler's full compare", () => {
  it('runs when a purchase reports a slot conflict, and takes a held slot out of the set', async () => {
    const dropId = await aLoadedDrop(3)
    await reconciler.tick()
    await heldOutsideRedis(dropId, 1)
    await redis.sadd(slotKeys(dropId).free, 1)

    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 2, 3])

    await untilNotified(dropId)
    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([2, 3])
  })

  it('walks 200,000 slots in chunks, and the steady pass stays short', async () => {
    const patient = new Database({ url: db.url, poolSize: 1, statementTimeoutMs: 60_000 })
    onTestFinished(() => patient.onApplicationShutdown())
    const dropId = await new DropsRepository(patient).create(aDrop({ approach: 'redis', stock: 200_000 }))
    await reconciler.tick()
    await reconciler.tick()
    await heldOutsideRedis(dropId, 4999)
    await redis.sadd(slotKeys(dropId).free, 4999)
    await redis.srem(slotKeys(dropId).free, 150_001)

    const steadyStartedAt = performance.now()
    await reconciler.tick()
    const steadyMs = performance.now() - steadyStartedAt
    await untilNotified(dropId)
    await reconciler.tick()

    expect(await redis.sismember(slotKeys(dropId).free, 4999)).toBe(0)
    expect(await redis.sismember(slotKeys(dropId).free, 150_001)).toBe(1)
    expect(await redis.scard(slotKeys(dropId).free)).toBe(199_999)
    expect(steadyMs).toBeLessThan(250)
  }, 120_000)
})

describe('settling a redis drop', () => {
  it('settles once the drop has ended, no hold can still commit, nothing is pending and a full compare finds the stores equal', async () => {
    const dropId = await aLoadedDrop(2)
    await redis.srem(slotKeys(dropId).free, 2)
    await endDrop(dropId, 8000)

    await reconciler.tick()
    expect(await statusOf(dropId)).toBe('ended')
    expect(await freeSlots(redis, dropId)).toEqual([1, 2])

    await reconciler.tick()
    expect(await statusOf(dropId)).toBe('settled')
  })

  it('waits while a claim is pending or a hold could still commit', async () => {
    const pending = await aLoadedDrop(2)
    await popped(pending, 1, 0)
    await endDrop(pending, 8000)
    const recent = await aLoadedDrop(2)
    await endDrop(recent, 1000)

    await reconciler.tick()
    await reconciler.tick()

    expect(await statusOf(pending)).toBe('ended')
    expect(await statusOf(recent)).toBe('ended')
  })
})

describe('one reconciler per drop', () => {
  it('lets a second worker take over when the first loses the connection holding its lock, and the first does nothing more', async () => {
    const dropId = await aLoadedDrop(3)
    const standby = await startWorker()
    onTestFinished(() => standby.close())
    const second = standby.get(SlotReconciler)
    await popped(dropId, 1, orphanGraceMs + 1000)
    await second.tick()
    expect(await freeSlots(redis, dropId)).toEqual([2, 3])

    await db.pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
       WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    )
    await delay(100)
    await second.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 2, 3])

    await popped(dropId, 2, orphanGraceMs + 1000)
    await expect(reconciler.tick()).rejects.toThrow(`drop ${String(dropId)}`)
    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 3])

    await second.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 2, 3])
  })
})

describe('the slots of a drop with nothing left to keep', () => {
  it('stops keeping a drop once it has settled', async () => {
    const dropId = await aLoadedDrop(1)
    await endDrop(dropId, 8000)
    await reconciler.tick()
    expect(await statusOf(dropId)).toBe('settled')
    await popped(dropId, 1, orphanGraceMs + 1000)

    await reconciler.tick()

    expect(await freeSlots(redis, dropId)).toEqual([])
  })
})
