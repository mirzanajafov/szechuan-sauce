import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { openingMarginMs, orphanGraceMs } from '../src/config.ts'
import { Database, databaseNow } from '../src/database/database.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { DropSlots, slotKeys, slotsKeptAfterTheEndMs } from '../src/slots/drop-slots.ts'
import { SlotReconciler } from '../src/slots/slot-reconciler.ts'
import { notifyConflict, slotChunk } from '../src/slots/slots.repository.ts'
import { parseSettledDrops } from '../../../tools/lab/src/container-logs.ts'
import { startWorker } from './support/apps.ts'
import { aDrop } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertReservation } from './support/fixtures.ts'
import { freeSlots, loadSlots, pendingSlots, slotDrop } from './support/slots.ts'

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
  worker = await startWorker(db)
  reconciler = worker.get(SlotReconciler)
  redis = worker.get(Redis)
  return () => worker.close()
})

function keptForThisTest(dropId: number): number {
  onTestFinished(async () => {
    await db.pool.query(`UPDATE drops SET status = 'settled' WHERE id = $1`, [dropId])
  })
  return dropId
}

async function aRedisDrop(stock: number, drops = worker.get(DropsRepository)): Promise<number> {
  return keptForThisTest(await drops.create(aDrop({ approach: 'redis', stock })))
}

async function aRedisDropOpeningAt(startsAt: Date, stock = 3): Promise<number> {
  return keptForThisTest(await worker.get(DropsRepository).create(aDrop({ approach: 'redis', stock, startsAt })))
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

async function releasedAgo(reservationId: string, agoMs: number): Promise<void> {
  await db.pool.query('UPDATE reservations SET released_at = clock_timestamp() - make_interval(secs => $2::float / 1000) WHERE id = $1', [reservationId, agoMs])
}

async function confirmedIn(dropId: number, slot: number): Promise<void> {
  await insertReservation(db.pool, { dropId, slot, status: 'confirmed', confirmedAfter: '1 second' })
}

async function heldOutsideRedis(dropId: number, slot: number): Promise<void> {
  await insertReservation(db.pool, { dropId, slot })
  await redis.srem(slotKeys(dropId).free, slot)
}

async function tickUntil(done: () => Promise<boolean>, withinMs = 2000, by = reconciler): Promise<void> {
  const deadline = Date.now() + withinMs
  while (Date.now() < deadline) {
    await by.tick()
    if (await done()) return
    await delay(20)
  }
  throw new Error('the reconciler never got there')
}

function loggedLines(calls: readonly unknown[][]): string[] {
  return calls.map(([message]) => String(message))
}

async function tickFor(ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    await reconciler.tick()
    await delay(100)
  }
}

async function tickUntilItFails(): Promise<Error> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const failure = await reconciler.tick().then(
      () => undefined,
      (error: unknown) => error,
    )
    if (failure instanceof Error) return failure
    await delay(20)
  }
  throw new Error('no tick failed')
}

describe('loading a redis drop', () => {
  it('writes every slot no live hold carries into the free set, and a claim for every reservation', async () => {
    const dropId = await aRedisDrop(5)
    await insertReservation(db.pool, { dropId, slot: 1 })
    await insertReservation(db.pool, { dropId, slot: 2, status: 'confirmed', confirmedAfter: '1 second' })
    await insertReservation(db.pool, { dropId, slot: 3, status: 'expired' })

    await reconciler.tick()

    const { rows } = await db.pool.query<{ account_id: string; slot: number; idempotency_key: string }>(
      'SELECT account_id, slot, idempotency_key FROM reservations WHERE drop_id = $1',
      [dropId],
    )
    expect(await freeSlots(redis, dropId)).toEqual([3, 4, 5])
    expect(await redis.hgetall(slotKeys(dropId).claims)).toEqual(
      Object.fromEntries(rows.map((row) => [row.account_id, `${String(row.slot)} 0 ${row.idempotency_key}`])),
    )
    expect(await redis.get(slotKeys(dropId).ready)).toBe(String((await slotDrop(db.pool, dropId)).createdAt.getTime()))
    expect(await redis.exists(slotKeys(dropId).ended)).toBe(0)
  })

  it('loads a wiped drop again, and compares once the purchases in flight at the load can no longer commit', async () => {
    const dropId = await aLoadedDrop(3)
    await reconciler.tick()
    await insertReservation(db.pool, { dropId, slot: 2 })
    await redis.unlink(...Object.values(slotKeys(dropId)))

    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 3])

    await insertReservation(db.pool, { dropId, slot: 3 })
    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 3])
    await tickUntil(async () => (await freeSlots(redis, dropId)).join() === '1', orphanGraceMs + 3000)
  }, 30_000)

  it('compares after a load that begins inside the margin before the opening, and after none that begins outside it, since no purchase can be in flight then', async () => {
    const now = (await databaseNow(db.pool)).getTime()
    const outside = await aRedisDropOpeningAt(new Date(now + openingMarginMs + 3000))
    const inside = await aRedisDropOpeningAt(new Date(now + openingMarginMs - 3000))
    await reconciler.tick()
    await insertReservation(db.pool, { dropId: outside, slot: 2 })
    await insertReservation(db.pool, { dropId: inside, slot: 2 })

    await tickUntil(async () => (await freeSlots(redis, inside)).join() === '1,3', orphanGraceMs + 3000)
    await reconciler.tick()
    expect(await freeSlots(redis, outside)).toEqual([1, 2, 3])

    await notifyConflict(db.pool, outside)
    await tickUntil(async () => (await freeSlots(redis, outside)).join() === '1,3')
  }, 30_000)

  it('compares after neither a reload nor a reconnect before the opening, and after a reload once the drop is open as before', async () => {
    const open = await aRedisDrop(3)
    const reloaded = await aRedisDropOpeningAt(new Date(Date.now() + 60_000))
    const reconnected = await aRedisDropOpeningAt(new Date(Date.now() + 60_000))
    await reconciler.tick()
    await redis.unlink(...Object.values(slotKeys(open)), ...Object.values(slotKeys(reloaded)))
    const ready = once(redis, 'ready')
    redis.disconnect(true)
    await ready
    await reconciler.tick()
    for (const dropId of [open, reloaded, reconnected]) await insertReservation(db.pool, { dropId, slot: 2 })

    await tickUntil(async () => (await freeSlots(redis, open)).join() === '1,3', orphanGraceMs + 3000)
    await tickFor(orphanGraceMs)
    expect(await freeSlots(redis, reloaded)).toEqual([1, 2, 3])
    expect(await freeSlots(redis, reconnected)).toEqual([1, 2, 3])

    await notifyConflict(db.pool, reloaded)
    await notifyConflict(db.pool, reconnected)
    await tickUntil(async () => (await freeSlots(redis, reloaded)).join() === '1,3' && (await freeSlots(redis, reconnected)).join() === '1,3')
  }, 45_000)

  it('loads an ended drop with its ended flag, so no claim pops a slot after the end', async () => {
    const dropId = await aRedisDrop(2)
    await endDrop(dropId, 0)

    await reconciler.tick()

    expect(await redis.exists(slotKeys(dropId).ended)).toBe(1)
    expect(await redis.exists(slotKeys(dropId).ready)).toBe(1)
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

  it('leaves ready unset when loading fails halfway, so purchases keep answering 503 until a load completes', async () => {
    const dropId = await aRedisDrop(2)
    await insertReservation(db.pool, { dropId, slot: 1 })
    const addClaims = vi.spyOn(worker.get(DropSlots), 'addClaims').mockRejectedValueOnce(new Error('Redis went away'))
    onTestFinished(() => {
      addClaims.mockRestore()
    })

    await expect(reconciler.tick()).rejects.toThrow('Redis went away')
    expect(await redis.exists(slotKeys(dropId).ready)).toBe(0)

    await reconciler.tick()
    expect(await redis.get(slotKeys(dropId).ready)).toBe(String((await slotDrop(db.pool, dropId)).createdAt.getTime()))
  })

  it('leaves alone a redis drop that has no slots', async () => {
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds)
       VALUES ('no slots', 5, 'redis', false, now(), now(), now() + interval '2 minutes', 10) RETURNING id`,
    )
    const dropId = keptForThisTest(Number(rows[0]?.id))

    await reconciler.tick()

    expect(await redis.exists(slotKeys(dropId).ready)).toBe(0)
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

  it('gives back a released slot whose give-back was lost, once the release is a second old', async () => {
    const dropId = await aLoadedDrop(3)
    await reconciler.tick()
    await redis.srem(slotKeys(dropId).free, 2)
    const released = await insertReservation(db.pool, { dropId, slot: 2, status: 'cancelled' })

    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 3])

    await releasedAgo(released, 2000)
    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 2, 3])
  })

  it('leaves a released slot alone when a buyer has already popped it again', async () => {
    const dropId = await aLoadedDrop(2)
    await reconciler.tick()
    await releasedAgo(await insertReservation(db.pool, { dropId, slot: 1, status: 'cancelled' }), 2000)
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

    await notifyConflict(db.pool, dropId)
    await tickUntil(async () => (await freeSlots(redis, dropId)).join() === '2,3')
  })

  it("runs on the first pass after the worker's Redis client is ready again, as after a Redis restart, where a steady pass left the set wrong", async () => {
    const dropId = await aLoadedDrop(3)
    await reconciler.tick()
    await heldOutsideRedis(dropId, 1)
    await redis.sadd(slotKeys(dropId).free, 1)

    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 2, 3])

    const ready = once(redis, 'ready')
    redis.disconnect(true)
    await ready
    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([2, 3])
  })

  it('runs again once the purchases in flight at a reconnect can no longer commit, so a hold committed after the first compare leaves the set with no pop', async () => {
    const dropId = await aRedisDrop(3)
    await loadSlots(db.pool, redis, dropId, [1, 2, 3])
    await reconciler.tick()
    const ready = once(redis, 'ready')
    redis.disconnect(true)
    await ready
    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 2, 3])

    await insertReservation(db.pool, { dropId, slot: 2 })
    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 2, 3])
    await tickUntil(async () => (await freeSlots(redis, dropId)).join() === '1,3', orphanGraceMs + 3000)
  }, 30_000)

  it('compares again on the next pass when a compare fails halfway, without letting the drop go', async () => {
    const dropId = await aLoadedDrop(3)
    await heldOutsideRedis(dropId, 1)
    await redis.sadd(slotKeys(dropId).free, 1)
    const missingBetween = vi.spyOn(worker.get(DropSlots), 'missingBetween').mockRejectedValueOnce(new Error('Redis timed out'))
    onTestFinished(() => {
      missingBetween.mockRestore()
    })

    await notifyConflict(db.pool, dropId)
    expect((await tickUntilItFails()).message).toContain('Redis timed out')
    expect(await freeSlots(redis, dropId)).toEqual([1, 2, 3])
    await reconciler.tick()

    expect(await freeSlots(redis, dropId)).toEqual([2, 3])
  })

  it('walks 200,000 slots in chunks of 5,000 on a compare, and never walks them on a steady pass', async () => {
    const patient = new Database({ url: db.url, poolSize: 1, statementTimeoutMs: 60_000 })
    onTestFinished(() => patient.onApplicationShutdown())
    const dropId = await aRedisDrop(200_000, new DropsRepository(patient))
    await reconciler.tick()
    await reconciler.tick()
    const free = slotKeys(dropId).free
    await heldOutsideRedis(dropId, slotChunk)
    await redis.sadd(free, slotChunk)
    await redis.srem(free, slotChunk + 1, 200_000)

    const walked = vi.spyOn(worker.get(DropSlots), 'missingBetween')
    onTestFinished(() => {
      walked.mockRestore()
    })

    await reconciler.tick()
    expect(walked).not.toHaveBeenCalled()
    expect(await redis.sismember(free, slotChunk)).toBe(1)

    await notifyConflict(db.pool, dropId)
    await tickUntil(async () => (await redis.sismember(free, slotChunk)) === 0)
    expect(walked.mock.calls).toContainEqual([dropId, 1, slotChunk])
    expect(walked.mock.calls).toContainEqual([dropId, 200_000 - slotChunk + 1, 200_000])
    expect(await redis.smismember(free, slotChunk + 1, 200_000)).toEqual([1, 1])
    expect(await redis.scard(free)).toBe(199_999)
  }, 120_000)
})

describe('settling a redis drop', () => {
  it('logs the wall time of its passes, loads and compares when the drop settles, counted since its load', async () => {
    const logged = vi.spyOn(Logger.prototype, 'log')
    onTestFinished(() => {
      logged.mockRestore()
    })
    const dropId = await aLoadedDrop(2)
    await endDrop(dropId, 8000)

    await tickUntil(async () => (await statusOf(dropId)) === 'settled')

    const [settled, ...more] = parseSettledDrops('szechuan-lab-worker-1', loggedLines(logged.mock.calls))
    if (!settled) throw new Error(`no line said how the slots of drop ${String(dropId)} settled`)
    expect(more).toEqual([])
    expect(settled).toMatchObject({
      dropId,
      since: 'its load',
      passes: { failed: 0 },
      loads: { count: 1, failed: 0 },
      compares: { failed: 0 },
      orphans: { givenBack: 0, foundHeld: 0 },
      conflicts: 0,
    })
    expect(settled.loads.totalMs).toBeGreaterThan(0)
    expect(settled.passes.count).toBeGreaterThanOrEqual(2)
    expect(settled.compares.count).toBeGreaterThanOrEqual(1)
    for (const { totalMs, longestMs } of [settled.passes, settled.loads, settled.compares]) expect(longestMs).toBeLessThanOrEqual(totalMs)
  })

  it('counts the orphans it gave back apart from those it found held, and each conflict reported for its own drop, in the line it logs when the drop settles', async () => {
    const logged = vi.spyOn(Logger.prototype, 'log')
    onTestFinished(() => {
      logged.mockRestore()
    })
    const dropId = await aRedisDropOpeningAt(new Date(Date.now() + openingMarginMs + 60_000), 5)
    const other = await aRedisDrop(1)
    await reconciler.tick()
    await popped(dropId, 1, orphanGraceMs + 1000)
    await popped(dropId, 2, orphanGraceMs + 1000)
    await popped(dropId, 4, orphanGraceMs + 1000)
    await confirmedIn(dropId, 2)
    await confirmedIn(dropId, 3)

    await reconciler.tick()
    expect(await freeSlots(redis, dropId)).toEqual([1, 3, 4, 5])

    await notifyConflict(db.pool, dropId)
    await tickUntil(async () => (await freeSlots(redis, dropId)).join() === '1,4,5')
    await confirmedIn(dropId, 5)
    await notifyConflict(db.pool, other)
    await notifyConflict(db.pool, dropId)
    await tickUntil(async () => (await freeSlots(redis, dropId)).join() === '1,4')
    await endDrop(dropId, 8000)
    await tickUntil(async () => (await statusOf(dropId)) === 'settled')

    expect(parseSettledDrops('szechuan-lab-worker-1', loggedLines(logged.mock.calls))).toMatchObject([
      { dropId, orphans: { givenBack: 2, foundHeld: 1 }, conflicts: 2 },
    ])
  })

  it('counts no conflict a standby heard before it took the drop over, so every count on its line starts where its passes do', async () => {
    const logged = vi.spyOn(Logger.prototype, 'log')
    onTestFinished(() => {
      logged.mockRestore()
    })
    const first = await startWorker(db)
    let firstClosed = false
    onTestFinished(async () => {
      if (!firstClosed) await first.close()
    })
    const owner = first.get(SlotReconciler)
    const dropId = await aRedisDropOpeningAt(new Date(Date.now() + openingMarginMs + 60_000), 2)
    await owner.tick()
    await reconciler.tick()
    await confirmedIn(dropId, 1)

    await notifyConflict(db.pool, dropId)
    await notifyConflict(db.pool, dropId)
    await tickUntil(async () => (await freeSlots(redis, dropId)).join() === '2', 2000, owner)
    await reconciler.tick()
    firstClosed = true
    await first.close()
    await endDrop(dropId, 8000)
    await tickUntil(async () => (await statusOf(dropId)) === 'settled')

    expect(parseSettledDrops('szechuan-lab-worker-1', loggedLines(logged.mock.calls))).toMatchObject([{ dropId, since: 'a later pass', conflicts: 0 }])
  })

  it('counts a load that failed apart from the one that finished', async () => {
    const logged = vi.spyOn(Logger.prototype, 'log')
    onTestFinished(() => {
      logged.mockRestore()
    })
    const dropId = await aRedisDrop(2)
    await insertReservation(db.pool, { dropId, slot: 1, status: 'confirmed', confirmedAfter: '1 second' })
    const addClaims = vi.spyOn(worker.get(DropSlots), 'addClaims').mockRejectedValueOnce(new Error('Redis went away'))
    onTestFinished(() => {
      addClaims.mockRestore()
    })
    await expect(reconciler.tick()).rejects.toThrow('Redis went away')
    await endDrop(dropId, 8000)

    await tickUntil(async () => (await statusOf(dropId)) === 'settled')

    expect(parseSettledDrops('szechuan-lab-worker-1', loggedLines(logged.mock.calls))).toMatchObject([
      { dropId, since: 'its load', passes: { failed: 1 }, loads: { count: 1, failed: 1 } },
    ])
  })

  it('says a keeper that found the drop already loaded counted only since a later pass', async () => {
    const logged = vi.spyOn(Logger.prototype, 'log')
    onTestFinished(() => {
      logged.mockRestore()
    })
    const dropId = await aRedisDrop(2)
    await loadSlots(db.pool, redis, dropId, [1, 2])
    await endDrop(dropId, 8000)

    await tickUntil(async () => (await statusOf(dropId)) === 'settled')

    expect(parseSettledDrops('szechuan-lab-worker-1', loggedLines(logged.mock.calls))).toMatchObject([
      { dropId, since: 'a later pass', loads: { count: 0, totalMs: 0, longestMs: 0 } },
    ])
  })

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

  it('does not settle on a compare a reconnect interrupted, and compares again on the next pass', async () => {
    const dropId = await aLoadedDrop(2)
    await endDrop(dropId, 8000)
    const slots = worker.get(DropSlots)
    const missingBetween = slots.missingBetween.bind(slots)
    const read = vi.spyOn(slots, 'missingBetween').mockImplementationOnce(async (...args) => {
      const ready = once(redis, 'ready')
      redis.disconnect(true)
      await ready
      return missingBetween(...args)
    })
    onTestFinished(() => {
      read.mockRestore()
    })

    await reconciler.tick()
    expect(read).toHaveBeenCalled()
    expect(await statusOf(dropId)).toBe('ended')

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

  it('does not compare an ended drop over and over while one of its holds is still live', async () => {
    const dropId = await aLoadedDrop(2)
    await reconciler.tick()
    await insertReservation(db.pool, { dropId, slot: 1 })
    await endDrop(dropId, 8000)
    const missingBetween = vi.spyOn(worker.get(DropSlots), 'missingBetween')
    onTestFinished(() => {
      missingBetween.mockRestore()
    })

    await reconciler.tick()
    await reconciler.tick()

    expect(missingBetween.mock.calls.filter(([id]) => id === dropId)).toEqual([])
    expect(await statusOf(dropId)).toBe('ended')
  })
})

describe('the slot keys of an ended drop', () => {
  const clockSkewMs = 2000
  const nearAnHourFrom = (at: number) => (expiry: number) => Math.abs(expiry - (at + slotsKeptAfterTheEndMs)) < clockSkewMs

  async function expiriesOf(dropId: number): Promise<number[]> {
    const keys = Object.values(slotKeys(dropId))
    const expiries = await Promise.all(keys.map((key) => redis.pexpiretime(key)))
    return expiries.filter((expiry) => expiry !== -2)
  }

  it('all expire an hour after the end, set after a give-back in the very pass that settles the drop, so a settled drop never holds Redis for good', async () => {
    const dropId = await aLoadedDrop(1)
    await popped(dropId, 1, orphanGraceMs + 1000)
    await endDrop(dropId, 8000)
    const endsAt = (await worker.get(DropsRepository).find(dropId))?.endsAt.getTime() ?? 0

    await reconciler.tick()

    expect(await statusOf(dropId)).toBe('settled')
    expect(await freeSlots(redis, dropId)).toEqual([1])
    const expiries = await expiriesOf(dropId)
    expect(expiries).toHaveLength(3)
    expect(expiries.every(nearAnHourFrom(endsAt))).toBe(true)
  })

  it('expire an hour from now for a drop still unsettled an hour past its end, never in the past, so it loads once and settles', async () => {
    const hourAgo = Date.now() - slotsKeptAfterTheEndMs
    const dropId = keptForThisTest(
      await worker
        .get(DropsRepository)
        .create(
          aDrop({ approach: 'redis', stock: 1, opensAt: new Date(hourAgo - 3000), startsAt: new Date(hourAgo - 2000), endsAt: new Date(hourAgo - 1000) }),
        ),
    )
    await endDrop(dropId, slotsKeptAfterTheEndMs)

    await reconciler.tick()
    const loadedAt = Date.now()
    const afterTheLoad = await expiriesOf(dropId)

    expect(await statusOf(dropId)).toBe('ended')
    expect(afterTheLoad).toHaveLength(3)
    expect(afterTheLoad.every(nearAnHourFrom(loadedAt))).toBe(true)

    await reconciler.tick()
    const settledAt = Date.now()
    const afterTheSettle = await expiriesOf(dropId)

    expect(await statusOf(dropId)).toBe('settled')
    expect(afterTheSettle).toHaveLength(3)
    expect(afterTheSettle.every(nearAnHourFrom(settledAt))).toBe(true)
  })
})

describe('one reconciler per drop', () => {
  it('lets a second worker take over when the first loses the connection holding its lock, and the first does nothing more', async () => {
    const dropId = await aLoadedDrop(3)
    const standby = await startWorker(db)
    onTestFinished(() => standby.close())
    const second = standby.get(SlotReconciler)
    await popped(dropId, 1, orphanGraceMs + 1000)
    await second.tick()
    expect(await freeSlots(redis, dropId)).toEqual([2, 3])

    await db.pool.query(
      `SELECT pg_terminate_backend(pid, 5000) FROM pg_locks
       WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    )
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
