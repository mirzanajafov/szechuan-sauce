import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { apiStatementTimeoutMs } from '../src/config.ts'
import { Database } from '../src/database/database.ts'
import { DropConfigs } from '../src/drops/drop-configs.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { RedisGate } from '../src/purchases/redis.gate.ts'
import { DropSlots, slotKeys } from '../src/slots/drop-slots.ts'
import { slotConflicts } from '../src/slots/slots.repository.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { aBuyer, insertReservation } from './support/fixtures.ts'
import { cancel, purchase } from './support/requests.ts'
import { freeSlots, loadSlots, pendingSlots, slotDrop, slotsUpTo } from './support/slots.ts'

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

async function holdingConnections(app: NestFastifyApplication, count: number): Promise<void> {
  const held = await Promise.all(Array.from({ length: count }, () => app.get(Database).pool.connect()))
  onTestFinished(() => {
    for (const client of held) client.release()
  })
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
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toMatch(/^1 \d+ 0 key-00000001$/)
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

    await untilNotified(conflicts, dropId)
  })

  it('wakes the reconciler too when an account that already holds a slot popped another, which someone else may hold', async () => {
    const dropId = await aRedisDrop(2, [2])
    const buyer = await aBuyer(db.pool)
    await insertReservation(db.pool, { dropId, slot: 1, accountId: buyer.accountId })
    const conflicts = await listeningForConflicts()

    expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 409, answer: { outcome: 'already_reserved' } })

    await untilNotified(conflicts, dropId)
    expect(await freeSlots(redis, dropId)).toEqual([2])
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
    await redis.hset(slotKeys(dropId).claims, buyer.accountId, '1 1 0 key-00000001')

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
    const drop = await app.get(DropsRepository).find(dropId)
    if (!drop) throw new Error('the drop was not created')
    const buyer = await aBuyer(db.pool)

    const outcome = await app.get(RedisGate).purchase({
      drop,
      accountId: buyer.accountId,
      idempotencyKey: 'key-00000001',
      reservationId: randomUUID(),
      deadline: Date.now() + apiStatementTimeoutMs - 100,
    })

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
  const orphanPass = async (dropId: number, slot: number) => {
    await redis.multi().sadd(slotKeys(dropId).free, slot).zrem(slotKeys(dropId).pending, slot).exec()
  }

  it("resumes the claim its earlier attempt made when that attempt's reply was lost, holds that slot, and stamps the claim and the pending entry again together", async () => {
    const dropId = await aRedisDrop(2)
    const buyer = await aBuyer(db.pool)
    const lost = await app.get(DropSlots).claim(await drop(dropId), buyer.accountId, key)
    if (lost.kind !== 'claimed') throw new Error('the lost attempt claimed nothing')
    const claimedAt = Number(await redis.zscore(slotKeys(dropId).pending, lost.slot))
    await delay(5)

    expect(await app.get(DropSlots).claim(await drop(dropId), buyer.accountId, key)).toEqual(lost)
    const [slot, stamp, resumed] = (await redis.hget(slotKeys(dropId).claims, buyer.accountId))?.split(' ') ?? []
    expect([slot, resumed]).toEqual([String(lost.slot), '1'])
    expect(Number(stamp)).toBeGreaterThan(claimedAt)
    expect(Number(await redis.zscore(slotKeys(dropId).pending, lost.slot))).toBe(Number(stamp))

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([lost.slot])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await freeSlots(redis, dropId)).toEqual(slotsUpTo(2).filter((free) => free !== lost.slot))
  })

  it('claims afresh once the orphan pass gave the slot back, so the slot is never free and held at once', async () => {
    const dropId = await aRedisDrop(2)
    const buyer = await aBuyer(db.pool)
    const lost = await app.get(DropSlots).claim(await drop(dropId), buyer.accountId, key)
    if (lost.kind !== 'claimed') throw new Error('the lost attempt claimed nothing')
    await orphanPass(dropId, lost.slot)

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    const held = await slotsHeldIn(db, dropId)
    expect(held).toHaveLength(1)
    expect(await freeSlots(redis, dropId)).toEqual(slotsUpTo(2).filter((free) => !held.includes(free)))
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it("leaves a slot given back and popped by another buyer to that buyer, and gives back nothing on the stale claim's behalf", async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const other = await aBuyer(db.pool)
    await app.get(DropSlots).claim(await drop(dropId), buyer.accountId, key)
    await orphanPass(dropId, 1)
    await delay(5)
    await app.get(DropSlots).claim(await drop(dropId), other.accountId, 'key-another-buyer')
    const othersClaim = await redis.hget(slotKeys(dropId).claims, other.accountId)
    const othersStamp = await redis.zscore(slotKeys(dropId).pending, 1)

    await app.get(DropSlots).giveBackClaim(dropId, buyer.accountId, 1, key)
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 409, answer: { outcome: 'sold_out' } })

    expect(await redis.hget(slotKeys(dropId).claims, other.accountId)).toBe(othersClaim)
    expect(await redis.zscore(slotKeys(dropId).pending, 1)).toBe(othersStamp)
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await slotsHeldIn(db, dropId)).toEqual([])
  })

  it('answers the retry of a purchase that completed with its hold, and puts nothing back in pending', async () => {
    const dropId = await aRedisDrop(2)
    const buyer = await aBuyer(db.pool)
    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    const free = await freeSlots(redis, dropId)
    const claim = await redis.hget(slotKeys(dropId).claims, buyer.accountId)

    expect(await purchase(app, dropId, buyer, key)).toMatchObject({ status: 200, answer: { outcome: 'replay' } })
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await freeSlots(redis, dropId)).toEqual(free)
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toBe(claim)
  })

  it('gives back neither a claim a retry resumed, while the retry may still be inserting, nor a claim under another key', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    await app.get(DropSlots).claim(await drop(dropId), buyer.accountId, key)
    await app.get(DropSlots).giveBackClaim(dropId, buyer.accountId, 1, 'key-another-request')
    await app.get(DropSlots).claim(await drop(dropId), buyer.accountId, key)
    await app.get(DropSlots).giveBackClaim(dropId, buyer.accountId, 1, key)

    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([1])
    expect(await redis.hexists(slotKeys(dropId).claims, buyer.accountId)).toBe(1)
  })

  it('gives back nothing from an attempt that failed after its retry resumed the claim, while the retry holds the slot', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer(db.pool)
    const other = await startApi(db, 2)
    onTestFinished(() => other.close())
    await app.get(DropConfigs).find(dropId)
    await holdingConnections(app, 2)

    const first = purchase(app, dropId, buyer, key)
    await untilPending(dropId, [1])
    expect(await purchase(other, dropId, buyer, key)).toMatchObject({ status: 201, answer: { outcome: 'held' } })

    expect(await first).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([1])
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  }, 15_000)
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
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toMatch(new RegExp(`^${String(held)} \\d+ 1 key-00000001$`))
    await delay(200)
    expect(conflicts).not.toContain(String(dropId))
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

async function untilNotified(payloads: readonly string[], dropId: number): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    if (payloads.includes(String(dropId))) return
    await delay(20)
  }
  throw new Error(`no conflict was notified for drop ${String(dropId)}`)
}

async function untilPending(dropId: number, slots: readonly number[]): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if ((await pendingSlots(redis, dropId)).join() === slots.join()) return
    await delay(10)
  }
  throw new Error(`slots ${slots.join(', ')} never became pending`)
}

async function untilInsertsWait(database: TestDatabase, count: number): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    const { rows } = await database.pool.query<{ waiting: number }>(
      "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO reservations%'",
    )
    if (rows[0]?.waiting === count) return
    await delay(10)
  }
  throw new Error(`${String(count)} inserts never waited on the drop's lock`)
}
