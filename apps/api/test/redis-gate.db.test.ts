import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { apiStatementTimeoutMs, claimOwnedMs, orphanGraceMs, takeoverMarginMs } from '../src/config.ts'
import { Database } from '../src/database/database.ts'
import { DropConfigs } from '../src/drops/drop-configs.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { RedisGate } from '../src/purchases/redis.gate.ts'
import { DropSlots, type Popped, slotKeys } from '../src/slots/drop-slots.ts'
import { slotConflicts } from '../src/slots/slots.repository.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { aBuyer, insertReservation } from './support/fixtures.ts'
import { cancel, purchase } from './support/requests.ts'
import { freeSlots, loadSlots, pendingSlots, slotDrop, slotsUpTo } from './support/slots.ts'
import { until } from './support/until.ts'

let db: TestDatabase
let app: NestFastifyApplication
let redis: Redis

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  app = await startApi(db, 2)
  redis = app.get(Redis)
  return () => app.close()
})

async function startApi(database: TestDatabase, poolSize: number): Promise<NestFastifyApplication> {
  const started = await createApp(AppModule.register(apiConfig(database.url, poolSize)))
  await started.init()
  return started
}

async function aRedisDrop(stock: number, loaded: readonly number[] = slotsUpTo(stock), on = app): Promise<number> {
  const dropId = await on.get(DropsRepository).create(aDrop({ approach: 'redis', stock }))
  if (loaded.length > 0) await loadSlots(on.get(Database).pool, redis, dropId, loaded)
  return dropId
}

async function slotsHeldIn(database: TestDatabase, dropId: number): Promise<number[]> {
  const { rows } = await database.pool.query<{ slot: number }>(
    "SELECT slot FROM reservations WHERE drop_id = $1 AND status IN ('held', 'confirmed') ORDER BY slot",
    [dropId],
  )
  return rows.map((row) => row.slot)
}

async function holdingConnections(app: NestFastifyApplication, count: number): Promise<(at: number) => Promise<void>> {
  const held = await Promise.all(Array.from({ length: count }, () => app.get(Database).pool.connect()))
  onTestFinished(() => {
    for (const client of held) client.release()
  })
  return async (at) => {
    await delay(Math.max(0, at - Date.now()))
    held.pop()?.release()
  }
}

async function gateBuying(dropId: number, accountId: string) {
  const drop = await app.get(DropsRepository).find(dropId)
  if (!drop) throw new Error(`drop ${String(dropId)} was not created`)
  return (deadline: number) => app.get(RedisGate).purchase({ drop, accountId, idempotencyKey: 'key-00000001', reservationId: randomUUID(), deadline })
}

async function aSilentRedis(): Promise<string> {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => sockets.add(socket))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  })
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('the silent Redis has no port')
  return `redis://127.0.0.1:${String(address.port)}`
}

async function lockingTheDrop(database: TestDatabase, dropId: number): Promise<() => Promise<void>> {
  const locker = await database.pool.connect()
  await locker.query('BEGIN')
  await locker.query('SELECT id FROM drops WHERE id = $1 FOR UPDATE', [dropId])
  let locked = true
  const unlock = async () => {
    if (!locked) return
    locked = false
    await locker.query('ROLLBACK')
    locker.release()
  }
  onTestFinished(unlock)
  return unlock
}

describe('buying under redis', () => {
  it('answers 503 until the drop is loaded into Redis, and takes nothing', async () => {
    const dropId = await aRedisDrop(2, [])

    expect(await purchase(app, dropId, await aBuyer(db.pool))).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([])
  })

  it('answers a loser from Redis alone, not final before the ended flag and final after it, while no database connection is free', async () => {
    const dropId = await aRedisDrop(1)
    await purchase(app, dropId, await aBuyer(db.pool))
    const late = await aBuyer(db.pool)
    await holdingConnections(app, 2)

    const open = await purchase(app, dropId, late)
    await app.get(DropSlots).markEnded(dropId)
    const ended = await purchase(app, dropId, late, 'key-00000002')

    expect(open).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: false } })
    expect(ended).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
  })

  it('gives its slot back at once when no database connection comes within the wait', async () => {
    const dropId = await aRedisDrop(1)
    await app.get(DropConfigs).find(dropId)
    await holdingConnections(app, 2)

    expect(await purchase(app, dropId, await aBuyer(db.pool))).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await freeSlots(redis, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  }, 15_000)

  it('leaves the claim pending when the server ends the connection during the insert, since the insert may have committed', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await lockingTheDrop(db, dropId)

    const answer = purchase(app, dropId, buyer)
    await untilInsertsWait(db, 1)
    await db.pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'INSERT INTO reservations%'")

    expect((await answer).status).toBe(500)
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([1])
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toMatch(/^1 \d+ key-00000001$/)
  })

  it('gives its slot back at once when the insert fails on the server, and lets the buyer claim afresh', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const unlock = await lockingTheDrop(db, dropId)

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await freeSlots(redis, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])

    await unlock()
    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('drops a held slot that Redis wrongly had free once a buyer pops it, and sells only the free one', async () => {
    const dropId = await aRedisDrop(2)
    await insertReservation(db.pool, { dropId, slot: 1 })

    const answers = [await purchase(app, dropId, await aBuyer(db.pool)), await purchase(app, dropId, await aBuyer(db.pool))]

    expect(answers.map((answer) => answer.answer.outcome).sort()).toEqual(['held', 'sold_out'])
    expect(await slotsHeldIn(db, dropId)).toEqual([1, 2])
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('wakes the reconciler with a notification when Redis handed out a slot someone holds', async () => {
    const dropId = await aRedisDrop(2, [1])
    await insertReservation(db.pool, { dropId, slot: 1 })
    const conflicts = await listeningForConflicts()

    await purchase(app, dropId, await aBuyer(db.pool))

    await untilNotified(conflicts, String(dropId))
  })

  it('wakes the reconciler too when an account that already holds a slot popped another, which someone else may hold', async () => {
    const dropId = await aRedisDrop(2, [2])
    const buyer = await aBuyer(db.pool)
    await insertReservation(db.pool, { dropId, slot: 1, accountId: buyer.accountId })
    const conflicts = await listeningForConflicts()

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 409, answer: { outcome: 'already_reserved' } })

    await untilNotified(conflicts, String(dropId))
    expect(await freeSlots(redis, dropId)).toEqual([2])
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toBe('2 0 key-00000001')
  })

  it("treats a claim value it can't read as none, so a fresh pop replaces an old one and the account's refused insert answers from Postgres", async () => {
    const dropId = await aRedisDrop(2, [2])
    const buyer = await aBuyer(db.pool)
    await insertReservation(db.pool, { dropId, slot: 1, accountId: buyer.accountId })
    await redis.hset(slotKeys(dropId).claims, buyer.accountId, '1')

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 409, answer: { outcome: 'already_reserved' } })
    expect(await freeSlots(redis, dropId)).toEqual([2])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toBe('2 0 key-00000001')
  })

  it('gives up with 503 after three more claims that all meet held slots', async () => {
    const dropId = await aRedisDrop(5, [1, 2, 3, 4])
    for (const slot of [1, 2, 3, 4]) await insertReservation(db.pool, { dropId, slot })
    const buyer = await aBuyer(db.pool)

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([1, 2, 3, 4])
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('treats a slot outside 1 to N, which the foreign key refuses, as Redis being wrong, and forgets the claim on it', async () => {
    const dropId = await aRedisDrop(1, [7])
    const buyer = await aBuyer(db.pool)

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: false } })
    expect(await slotsHeldIn(db, dropId)).toEqual([])
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toBeNull()
  })

  it("sells another slot to the account's request with another key, and leaves the dead claim of the other request pending for the reconciler", async () => {
    const dropId = await aRedisDrop(2)
    const buyer = await aBuyer(db.pool)
    await app.get(DropSlots).claim(await slotDrop(db.pool, dropId), buyer.accountId, 'key-another-request')
    const [dead] = await pendingSlots(redis, dropId)

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await slotsHeldIn(db, dropId)).toEqual(slotsUpTo(2).filter((slot) => slot !== dead))
    expect(await pendingSlots(redis, dropId)).toEqual([dead])
    expect(await freeSlots(redis, dropId)).toEqual([])
  })

  it('settles the pending claim of an earlier request that committed and died, when its retry finds the hold', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await app.get(DropSlots).claim(await slotDrop(db.pool, dropId), buyer.accountId, 'key-00000001')
    await insertReservation(db.pool, { dropId, slot: 1, accountId: buyer.accountId })

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 409, answer: { outcome: 'already_reserved' } })
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('claims afresh when the slot its claim names is back in the free set, so it never holds a slot Redis still offers', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await redis.hset(slotKeys(dropId).claims, buyer.accountId, '1 1 key-00000001')

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([1])
    expect(await freeSlots(redis, dropId)).toEqual([])
  })

  it.each([
    ['refuses every connection', () => Promise.resolve('redis://127.0.0.1:1'), 2000],
    ['takes the connection and never answers', aSilentRedis, 3000],
  ])('answers busy with Retry-After, soon, and takes nothing when Redis %s', async (_, redisAt, withinMs) => {
    const withoutRedis = await createApp(AppModule.register({ ...apiConfig(db.url, 2), redisUrl: await redisAt() }))
    await withoutRedis.init()
    onTestFinished(() => withoutRedis.close())
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)

    const started = Date.now()
    expect(await purchase(withoutRedis, dropId, buyer)).toMatchObject({
      status: 503,
      answer: { outcome: 'busy', retryAfterMs: 1000 },
      retryAfter: '1',
    })
    expect(Date.now() - started).toBeLessThan(withinMs)
    expect(await slotsHeldIn(db, dropId)).toEqual([])
  })

  it('answers 500, not busy, when Redis replies with an error, so a broken script does not look like load', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await redis.set(slotKeys(dropId).free, 'not a set')

    expect((await purchase(app, dropId, buyer)).status).toBe(500)
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toBeNull()
    expect(await slotsHeldIn(db, dropId)).toEqual([])
  })

  it('gives up before an insert that could commit after the deadline, and gives back the slot and the claim', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)

    const outcome = await (await gateBuying(dropId, buyer.accountId))(Date.now() + apiStatementTimeoutMs - 100)

    expect(outcome).toEqual({ kind: 'gave_up' })
    expect(await slotsHeldIn(db, dropId)).toEqual([])
    expect(await freeSlots(redis, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toBeNull()
  })

  it('gives back a slot that an account pops again after its own hold on it was cancelled, and answers with that hold', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const held = await purchase(app, dropId, buyer)
    if (held.answer.outcome !== 'held') throw new Error('the buyer got no hold')
    await cancel(app, held.answer.reservation.id, buyer)
    await redis.hdel(slotKeys(dropId).claims, buyer.accountId)

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 200, answer: { outcome: 'replay', reservation: { status: 'cancelled' } } })
    expect(await freeSlots(redis, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await purchase(app, dropId, await aBuyer(db.pool))).toMatchObject({ status: 201, answer: { outcome: 'held' } })
  })

  it('keeps a slot given back twice in the set once, so it sells once', async () => {
    const dropId = await aRedisDrop(1)
    const holder = await aBuyer(db.pool)
    const held = await purchase(app, dropId, holder)
    if (held.answer.outcome !== 'held') throw new Error('the first buyer got no hold')

    const cancelled = await cancel(app, held.answer.reservation.id, holder)
    await app.get(DropSlots).giveBack(dropId, [1])

    expect(cancelled.answer).toMatchObject({ outcome: 'cancelled' })
    expect(await freeSlots(redis, dropId)).toEqual([1])
    const answers = await Promise.all([purchase(app, dropId, await aBuyer(db.pool)), purchase(app, dropId, await aBuyer(db.pool))])
    expect(answers.map((answer) => answer.answer.outcome).sort()).toEqual(['held', 'sold_out'])
  })
})

describe("a retry with its own purchase's idempotency key", () => {
  const key = 'key-00000001'
  const drop = (dropId: number) => slotDrop(db.pool, dropId)
  const takeoverWindowMs = claimOwnedMs - apiStatementTimeoutMs - takeoverMarginMs
  const claimOf = (dropId: number, accountId: string) => redis.hget(slotKeys(dropId).claims, accountId)
  const redisNow = async () => {
    const [seconds, micros] = await redis.time()
    return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)
  }
  const scoreOf = async (dropId: number, slot: number) => Number(await redis.zscore(slotKeys(dropId).pending, slot))
  const popped = async (dropId: number, accountId: string, idempotencyKey = key): Promise<Popped> => {
    const claim = await app.get(DropSlots).claim(await drop(dropId), accountId, idempotencyKey)
    if (claim.kind !== 'claimed') throw new Error(`the claim found ${claim.kind}`)
    return claim
  }
  const orphanPass = async (dropId: number) => {
    const slots = app.get(DropSlots)
    await slots.settleOrphans(dropId, await slots.orphans(dropId, orphanGraceMs), new Set(await slotsHeldIn(db, dropId)))
  }
  const claimedAt = async (dropId: number, accountId: string, slot: number, stamp: number) => {
    await redis
      .multi()
      .zadd(slotKeys(dropId).pending, stamp, slot)
      .hset(slotKeys(dropId).claims, accountId, `${String(slot)} ${String(stamp)} ${key}`)
      .exec()
  }

  it("takes over the claim its earlier attempt made when that attempt's reply was lost, holds that slot, and stamps the claim and the pending entry again together", async () => {
    const dropId = await aRedisDrop(2)
    const buyer = await aBuyer(db.pool)
    const lost = await popped(dropId, buyer.accountId)
    await claimedAt(dropId, buyer.accountId, lost.slot, lost.stamp - 1000)

    const resumed = await popped(dropId, buyer.accountId)
    expect(resumed).toMatchObject({ slot: lost.slot, resumed: true })
    expect(resumed.stamp).toBeGreaterThan(lost.stamp - 1000)
    expect(await scoreOf(dropId, lost.slot)).toBe(resumed.stamp)
    expect(await claimOf(dropId, buyer.accountId)).toBe(`${String(lost.slot)} ${String(resumed.stamp)} ${key}`)

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([lost.slot])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await freeSlots(redis, dropId)).toEqual(slotsUpTo(2).filter((free) => free !== lost.slot))
  })

  it("stamps a takeover one past the claim it takes over, so the earlier attempt's stamp never matches it", async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const lost = await popped(dropId, buyer.accountId)
    await claimedAt(dropId, buyer.accountId, lost.slot, lost.stamp - 1000)

    expect((await popped(dropId, buyer.accountId)).stamp).toBe(lost.stamp - 999)
  })

  it("takes over a claim just inside its window, and owns it for the time the claim had left by Redis's clock, counted on the API's", async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await popped(dropId, buyer.accountId)
    const first = (await redisNow()) - takeoverWindowMs + 250
    await claimedAt(dropId, buyer.accountId, 1, first)

    const redisBefore = await redisNow()
    const apiBefore = Date.now()
    const taken = await popped(dropId, buyer.accountId)
    const apiAfter = Date.now()
    const redisAfter = await redisNow()

    expect(taken).toMatchObject({ slot: 1, stamp: first + 1, resumed: true })
    if (!taken.resumed) throw new Error('the claim was not taken over')
    expect(taken.ownedUntil - (first + claimOwnedMs)).toBeGreaterThanOrEqual(apiBefore - redisAfter)
    expect(taken.ownedUntil - (first + claimOwnedMs)).toBeLessThanOrEqual(apiAfter - redisBefore)
  })

  it('answers existing for a claim with just over a statement timeout left, since the reply and its scheduling need room before the gate checks the deadline', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await popped(dropId, buyer.accountId)
    const first = (await redisNow()) - (claimOwnedMs - apiStatementTimeoutMs) + 100
    await claimedAt(dropId, buyer.accountId, 1, first)

    expect(await app.get(DropSlots).claim(await drop(dropId), buyer.accountId, key)).toEqual({ kind: 'existing', slot: 1, stamp: first })
  })

  it('takes over a claim with the margin still left and holds its slot', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await popped(dropId, buyer.accountId)
    await claimedAt(dropId, buyer.accountId, 1, (await redisNow()) - takeoverWindowMs + 100)

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([1])
  })

  it('takes over no claim a millisecond past its window, and leaves the slot to the orphan pass while the purchase answers from Postgres', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await popped(dropId, buyer.accountId)
    const old = (await redisNow()) - takeoverWindowMs - 1
    await claimedAt(dropId, buyer.accountId, 1, old)

    expect(await app.get(DropSlots).claim(await drop(dropId), buyer.accountId, key)).toEqual({ kind: 'existing', slot: 1, stamp: old })
    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 409, answer: { outcome: 'sold_out' } })
    expect(await scoreOf(dropId, 1)).toBe(old)
    expect(await freeSlots(redis, dropId)).toEqual([])
  })

  it('returns a taken-over slot an orphan grace after the first pop, and the takeover still waiting for a connection then gives up without inserting it', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await popped(dropId, buyer.accountId)
    await app.get(DropConfigs).find(dropId)
    const release = await holdingConnections(app, 2)
    const first = (await redisNow()) - takeoverWindowMs + 1000
    await claimedAt(dropId, buyer.accountId, 1, first)

    const taking = purchase(app, dropId, buyer, key)
    await until('the takeover', async () => (await scoreOf(dropId, 1)) === first + 1, { everyMs: 10 })
    await until(
      'the orphan pass',
      async () => {
        await orphanPass(dropId)
        return (await freeSlots(redis, dropId)).includes(1)
      },
      { withinMs: orphanGraceMs },
    )
    const freedAt = await redisNow()
    await release(Date.now())

    expect(freedAt).toBeGreaterThanOrEqual(first + orphanGraceMs)
    expect(freedAt).toBeLessThan(first + orphanGraceMs + 2000)
    expect(await taking).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await slotsHeldIn(db, dropId)).toEqual([])
  }, 15_000)

  it.each([
    ['in step with', 0],
    ['1.5 s behind', 1500],
  ])("gives up a takeover whose connection comes too late to insert within the claim's owned time, with the API's clock %s Redis's", async (_, behindMs) => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await popped(dropId, buyer.accountId)
    const buying = await gateBuying(dropId, buyer.accountId)
    const release = await holdingConnections(app, 2)
    const first = (await redisNow()) - takeoverWindowMs + 1000
    await claimedAt(dropId, buyer.accountId, 1, first)
    const apiClock = Date.now.bind(Date)
    vi.spyOn(Date, 'now').mockImplementation(() => apiClock() - behindMs)
    onTestFinished(() => {
      vi.restoreAllMocks()
    })

    const outcome = buying(Date.now() + 60_000)
    const tooLateInMs = first + claimOwnedMs - apiStatementTimeoutMs + 500 - (await redisNow())
    await release(Date.now() + tooLateInMs)

    expect(await outcome).toEqual({ kind: 'gave_up' })
    expect(await scoreOf(dropId, 1)).toBe(first + 1)
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await slotsHeldIn(db, dropId)).toEqual([])
  })

  it('forgets only the claim it read, so an earlier request that found it stale cannot delete the claim a later request of the key made since', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const stale = { slot: 1, stamp: 1000 }
    await redis.hset(slotKeys(dropId).claims, buyer.accountId, `1 1000 ${key}`)

    await app.get(DropSlots).forgetClaim(dropId, buyer.accountId, stale)
    const later = await popped(dropId, buyer.accountId)
    await app.get(DropSlots).forgetClaim(dropId, buyer.accountId, stale)

    expect(await claimOf(dropId, buyer.accountId)).toBe(`1 ${String(later.stamp)} ${key}`)
    expect(await popped(dropId, buyer.accountId)).toMatchObject({ slot: 1, resumed: true })
  })

  it('gives a pop back by its stamp but keeps a claim that names another slot with the same stamp', async () => {
    const dropId = await aRedisDrop(2, [])
    const buyer = await aBuyer(db.pool)
    await redis.zadd(slotKeys(dropId).pending, 5000, 1)
    await redis.hset(slotKeys(dropId).claims, buyer.accountId, `2 5000 ${key}`)

    await app.get(DropSlots).giveBackClaim(dropId, buyer.accountId, { slot: 1, stamp: 5000 })

    expect(await freeSlots(redis, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await claimOf(dropId, buyer.accountId)).toBe(`2 5000 ${key}`)
  })

  it('gives a pop back by its stamp but keeps a claim that names the slot with a later stamp', async () => {
    const dropId = await aRedisDrop(1, [])
    const buyer = await aBuyer(db.pool)
    await redis.zadd(slotKeys(dropId).pending, 6000, 1)
    await redis.hset(slotKeys(dropId).claims, buyer.accountId, `1 7000 ${key}`)

    await app.get(DropSlots).giveBackClaim(dropId, buyer.accountId, { slot: 1, stamp: 6000 })

    expect(await freeSlots(redis, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await claimOf(dropId, buyer.accountId)).toBe(`1 7000 ${key}`)
  })

  it('claims afresh once the orphan pass gave the slot back, so the slot is never free and held at once', async () => {
    const dropId = await aRedisDrop(2)
    const buyer = await aBuyer(db.pool)
    const lost = await popped(dropId, buyer.accountId)
    await claimedAt(dropId, buyer.accountId, lost.slot, lost.stamp - orphanGraceMs - 1000)
    await orphanPass(dropId)
    expect(await freeSlots(redis, dropId)).toEqual([1, 2])

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    const held = await slotsHeldIn(db, dropId)
    expect(held).toHaveLength(1)
    expect(await freeSlots(redis, dropId)).toEqual(slotsUpTo(2).filter((free) => !held.includes(free)))
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('takes over no claim whose slot is back in the free set, even while its pending entry still carries the stamp', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await claimedAt(dropId, buyer.accountId, 1, Date.now() - 100)

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([1])
    expect(await freeSlots(redis, dropId)).toEqual([])
  })

  it("leaves a slot given back and popped by another buyer to that buyer, and gives back nothing for the stale claim's stamp", async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const other = await aBuyer(db.pool)
    const othersPop = await popped(dropId, other.accountId, 'key-another-buyer')
    const othersClaim = await claimOf(dropId, other.accountId)
    const stale = { slot: 1, stamp: othersPop.stamp - 50 }
    await redis.hset(slotKeys(dropId).claims, buyer.accountId, `1 ${String(stale.stamp)} ${key}`)

    await app.get(DropSlots).giveBackClaim(dropId, buyer.accountId, stale)
    await app.get(DropSlots).returnPopped(dropId, buyer.accountId, stale)
    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 409, answer: { outcome: 'sold_out' } })

    expect(await claimOf(dropId, other.accountId)).toBe(othersClaim)
    expect(await scoreOf(dropId, 1)).toBe(othersPop.stamp)
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await slotsHeldIn(db, dropId)).toEqual([])
  })

  it('answers the retry of a purchase that completed with its hold, and puts nothing back in pending', async () => {
    const dropId = await aRedisDrop(2)
    const buyer = await aBuyer(db.pool)
    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    const free = await freeSlots(redis, dropId)
    const claim = await claimOf(dropId, buyer.accountId)

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 200, answer: { outcome: 'replay' } })
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await freeSlots(redis, dropId)).toEqual(free)
    expect(await claimOf(dropId, buyer.accountId)).toBe(claim)
  })

  it('takes over no claim whose slot a release gave back after a lost settle, answers from Postgres, and sells the slot to the next buyer once', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const held = await purchase(app, dropId, buyer, key)
    if (held.answer.outcome !== 'held') throw new Error('the buyer got no hold')
    const claim = await claimOf(dropId, buyer.accountId)
    const [, stamp] = claim?.split(' ') ?? []
    await redis.zadd(slotKeys(dropId).pending, Number(stamp), 1)
    await cancel(app, held.answer.reservation.id, buyer)

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 200, answer: { outcome: 'replay', reservation: { status: 'cancelled' } } })
    expect(await claimOf(dropId, buyer.accountId)).toBe(claim)
    expect(await purchase(app, dropId, await aBuyer(db.pool))).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([1])
    expect(await freeSlots(redis, dropId)).toEqual([])
  })

  it('gives back nothing for an earlier attempt once a retry took its claim over, by either give-back', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const earlier = await popped(dropId, buyer.accountId)
    const retry = await popped(dropId, buyer.accountId)

    await app.get(DropSlots).giveBackClaim(dropId, buyer.accountId, earlier)
    await app.get(DropSlots).returnPopped(dropId, buyer.accountId, earlier)

    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await scoreOf(dropId, 1)).toBe(retry.stamp)
    expect(await claimOf(dropId, buyer.accountId)).toBe(`1 ${String(retry.stamp)} ${key}`)
  })

  it('leaves the slot pending when the retry that took over a claim gives up, since the earlier attempt may still insert it', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const buying = await gateBuying(dropId, buyer.accountId)
    await popped(dropId, buyer.accountId)

    const outcome = await buying(Date.now() + apiStatementTimeoutMs - 100)

    expect(outcome).toEqual({ kind: 'gave_up' })
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([1])
  })

  it("gives a fresh pop back at once when another key's request of the account replaced its claim, and leaves that claim alone", async () => {
    const dropId = await aRedisDrop(2)
    const buyer = await aBuyer(db.pool)
    const buying = await gateBuying(dropId, buyer.accountId)
    const release = await holdingConnections(app, 2)
    const startedAt = Date.now()

    const first = buying(startedAt + apiStatementTimeoutMs + 300)
    const [firstSlot] = await untilPendingCount(dropId, 1)
    if (firstSlot === undefined) throw new Error('the first request popped nothing')
    await app.get(DropSlots).forgetClaim(dropId, buyer.accountId, { slot: firstSlot, stamp: await scoreOf(dropId, firstSlot) })
    const replaced = await popped(dropId, buyer.accountId, 'key-another-request')
    const replacedClaim = await claimOf(dropId, buyer.accountId)
    await release(startedAt + 400)

    expect(await first).toEqual({ kind: 'gave_up' })
    expect(await freeSlots(redis, dropId)).toEqual([firstSlot])
    expect(await pendingSlots(redis, dropId)).toEqual([replaced.slot])
    expect(await claimOf(dropId, buyer.accountId)).toBe(replacedClaim)
  })

  it('returns a slot popped by an account that holds another, leaves the claim naming it dead, and never frees it for a stale stamp once someone else popped it', async () => {
    const dropId = await aRedisDrop(3, [1])
    const buyer = await aBuyer(db.pool)
    await insertReservation(db.pool, { dropId, slot: 3, accountId: buyer.accountId })
    const earlier = await popped(dropId, buyer.accountId)

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 409, answer: { outcome: 'already_reserved' } })
    expect(await claimOf(dropId, buyer.accountId)).toBe(`1 0 ${key}`)
    expect(await freeSlots(redis, dropId)).toEqual([1])

    const someone = await popped(dropId, (await aBuyer(db.pool)).accountId, 'key-someone-else')
    await app.get(DropSlots).returnPopped(dropId, buyer.accountId, earlier)
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await scoreOf(dropId, 1)).toBe(someone.stamp)

    expect(await purchase(app, dropId, buyer, 'key-00000002')).toMatchObject({ status: 409, answer: { outcome: 'already_reserved' } })
    expect(await scoreOf(dropId, 1)).toBe(someone.stamp)
  })

  it("returns the slot of a pop whose claim another key's request replaced, and leaves that request's claim alive", async () => {
    const dropId = await aRedisDrop(2)
    const buyer = await aBuyer(db.pool)
    const first = await popped(dropId, buyer.accountId)
    await app.get(DropSlots).forgetClaim(dropId, buyer.accountId, first)
    const replaced = await popped(dropId, buyer.accountId, 'key-another-request')
    const replacedClaim = await claimOf(dropId, buyer.accountId)

    await app.get(DropSlots).returnPopped(dropId, buyer.accountId, first)

    expect(await freeSlots(redis, dropId)).toEqual([first.slot])
    expect(await pendingSlots(redis, dropId)).toEqual([replaced.slot])
    expect(await claimOf(dropId, buyer.accountId)).toBe(replacedClaim)
  })

  it('reads a claim the loader wrote: it answers existing with its slot and stamp 0, and is forgotten by them', async () => {
    const dropId = await aRedisDrop(2, [1])
    const buyer = await aBuyer(db.pool)
    await app.get(DropSlots).addClaims(dropId, new Map([[buyer.accountId, { slot: 2, idempotencyKey: key }]]))

    expect(await app.get(DropSlots).claim(await drop(dropId), buyer.accountId, key)).toEqual({ kind: 'existing', slot: 2, stamp: 0 })
    await app.get(DropSlots).forgetClaim(dropId, buyer.accountId, { slot: 2, stamp: 0 })
    expect(await claimOf(dropId, buyer.accountId)).toBeNull()
  })

  it('gives back nothing from an earlier attempt that gave up while the retry that took over its claim was still inserting', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const other = await startApi(db, 2)
    onTestFinished(() => other.close())
    const buying = await gateBuying(dropId, buyer.accountId)
    const release = await holdingConnections(app, 2)
    const startedAt = Date.now()

    const first = buying(startedAt + apiStatementTimeoutMs + 300)
    await untilPendingCount(dropId, 1)
    const unlock = await lockingTheDrop(db, dropId)
    const retry = purchase(other, dropId, buyer, key)
    await untilInsertsWait(db, 1)
    await release(startedAt + 400)

    expect(await first).toEqual({ kind: 'gave_up' })
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([1])

    await unlock()
    expect(await retry).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([1])
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })
})

describe.each([
  ['as migrated', false],
  ['with the account index created after the slot index', true],
])('two requests from one account buying at once, %s', (_, accountIndexLast) => {
  it('are answered as one hold and its replay, with every other slot back in the set', async () => {
    const database = accountIndexLast ? await createTestDatabase() : db
    if (accountIndexLast) {
      onTestFinished(() => database.drop())
      await database.pool.query('DROP INDEX reservations_one_per_account')
      await database.pool.query('CREATE UNIQUE INDEX reservations_one_per_account ON reservations (drop_id, account_id)')
    }
    const api = accountIndexLast ? await startApi(database, 4) : app
    if (accountIndexLast) onTestFinished(() => api.close())
    const dropId = await aRedisDrop(3, slotsUpTo(3), api)
    const buyer = await aBuyer(database.pool)
    const unlock = await lockingTheDrop(database, dropId)
    const conflicts = await listeningForConflicts(database)

    const answers = Promise.all([purchase(api, dropId, buyer), purchase(api, dropId, buyer)])
    await untilInsertsWait(database, 2)
    await unlock()

    const settled = await answers
    expect(settled.map((answer) => answer.status).sort()).toEqual([200, 201])
    expect(new Set(settled.map(({ answer }) => ('reservation' in answer ? answer.reservation.id : undefined))).size).toBe(1)
    const [held] = await slotsHeldIn(database, dropId)
    expect(await freeSlots(redis, dropId)).toEqual(slotsUpTo(3).filter((slot) => slot !== held))
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toMatch(new RegExp(`^${String(held)} \\d+ key-00000001$`))
    await database.pool.query('SELECT pg_notify($1, $2)', [slotConflicts, 'after the answers'])
    await untilNotified(conflicts, 'after the answers')
    expect(conflicts).toEqual(['after the answers'])
  })
})

async function listeningForConflicts(database = db): Promise<string[]> {
  const listener = await database.pool.connect()
  onTestFinished(() => {
    listener.release(true)
  })
  const payloads: string[] = []
  listener.on('notification', (message) => {
    if (message.channel === slotConflicts && message.payload) payloads.push(message.payload)
  })
  await listener.query(`LISTEN ${listener.escapeIdentifier(slotConflicts)}`)
  return payloads
}

async function untilNotified(payloads: readonly string[], payload: string): Promise<void> {
  await until(`a notification of ${payload}`, () => payloads.includes(payload), { everyMs: 10 })
}

async function untilPendingCount(dropId: number, count: number): Promise<number[]> {
  let pending: number[] = []
  await until(
    `${String(count)} pending slots`,
    async () => {
      pending = await pendingSlots(redis, dropId)
      return pending.length === count
    },
    { everyMs: 10 },
  )
  return pending
}

async function untilInsertsWait(database: TestDatabase, count: number): Promise<void> {
  await until(
    `${String(count)} inserts waiting on the drop's lock`,
    async () => {
      const { rows } = await database.pool.query<{ waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO reservations%'",
      )
      return rows[0]?.waiting === count
    },
    { everyMs: 10 },
  )
}
