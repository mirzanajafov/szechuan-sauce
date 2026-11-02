import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { CancelAnswer, PurchaseAnswer } from '@szechuan/contracts'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { apiStatementTimeoutMs } from '../src/config.ts'
import { Database } from '../src/database/database.ts'
import { DropConfigs } from '../src/drops/drop-configs.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { RedisGate } from '../src/purchases/redis.gate.ts'
import { type SessionClaims, SessionTokens } from '../src/sessions/session-tokens.ts'
import { DropSlots, slotKeys } from '../src/slots/drop-slots.ts'
import { aDrop, apiConfig, sessionKeys } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertBuyers, insertReservation } from './support/fixtures.ts'
import { freeSlots, loadSlots, pendingSlots, slotsUpTo } from './support/slots.ts'

let db: TestDatabase
let app: NestFastifyApplication
let redis: Redis
const tokens = new SessionTokens(sessionKeys)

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
  if (loaded.length > 0) await loadSlots(redis, dropId, loaded)
  return dropId
}

async function aBuyer(database = db): Promise<SessionClaims> {
  const [buyer] = await insertBuyers(database.pool, 1)
  if (!buyer) throw new Error('inserting a buyer returned no session')
  return buyer
}

async function purchase(dropId: number, buyer: SessionClaims, key = 'key-00000001', on = app) {
  const response = await on.inject({
    method: 'POST',
    url: `/drops/${String(dropId)}/purchase`,
    headers: { authorization: `Bearer ${tokens.sign(buyer)}`, 'idempotency-key': key },
  })
  return { status: response.statusCode, answer: response.json<PurchaseAnswer>() }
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

    expect(await purchase(dropId, await aBuyer())).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([])
  })

  it('answers a loser from Redis alone, not final before the ended flag and final after it, while no database connection is free', async () => {
    const dropId = await aRedisDrop(1)
    await purchase(dropId, await aBuyer())
    const late = await aBuyer()
    await holdingConnections(app, 2)

    const open = await purchase(dropId, late)
    await app.get(DropSlots).markEnded(dropId)
    const ended = await purchase(dropId, late, 'key-00000002')

    expect(open).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: false } })
    expect(ended).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
  })

  it('gives its slot back at once when no database connection comes within the wait', async () => {
    const dropId = await aRedisDrop(1)
    await app.get(DropConfigs).find(dropId)
    await holdingConnections(app, 2)

    expect(await purchase(dropId, await aBuyer())).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await freeSlots(redis, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  }, 15_000)

  it('gives its slot back at once when the insert fails on the server, and lets the buyer claim afresh', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer()
    const unlock = await lockingTheDrop(db, dropId)

    expect(await purchase(dropId, buyer)).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await freeSlots(redis, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])

    await unlock()
    expect(await purchase(dropId, buyer)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('drops a held slot that Redis wrongly had free once a buyer pops it, and sells only the free one', async () => {
    const dropId = await aRedisDrop(2)
    await insertReservation(db.pool, { dropId, slot: 1 })

    const answers = [await purchase(dropId, await aBuyer()), await purchase(dropId, await aBuyer())]

    expect(answers.map((answer) => answer.answer.outcome).sort()).toEqual(['held', 'sold_out'])
    expect(await slotsHeldIn(db, dropId)).toEqual([1, 2])
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('gives up with 503 after three more claims that all meet held slots', async () => {
    const dropId = await aRedisDrop(5, [1, 2, 3, 4])
    for (const slot of [1, 2, 3, 4]) await insertReservation(db.pool, { dropId, slot })
    const buyer = await aBuyer()

    expect(await purchase(dropId, buyer)).toMatchObject({ status: 503, answer: { outcome: 'busy' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([1, 2, 3, 4])
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('treats a slot outside 1 to N, which the foreign key refuses, as Redis being wrong, and forgets the claim on it', async () => {
    const dropId = await aRedisDrop(1, [7])
    const buyer = await aBuyer()

    expect(await purchase(dropId, buyer)).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: false } })
    expect(await slotsHeldIn(db, dropId)).toEqual([])
    expect(await freeSlots(redis, dropId)).toEqual([])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toBeNull()
  })

  it('settles the pending claim of an earlier request that died, when the retry holds its slot', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer()
    await app.get(DropSlots).claim(dropId, buyer.accountId)

    expect(await purchase(dropId, buyer)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(await slotsHeldIn(db, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('settles the pending claim of an earlier request that committed and died, when its retry finds the hold', async () => {
    const dropId = await aRedisDrop(1)
    const buyer = await aBuyer()
    await app.get(DropSlots).claim(dropId, buyer.accountId)
    await insertReservation(db.pool, { dropId, slot: 1, accountId: buyer.accountId })

    expect(await purchase(dropId, buyer)).toMatchObject({ status: 409, answer: { outcome: 'already_reserved' } })
    expect(await pendingSlots(redis, dropId)).toEqual([])
  })

  it('fails fast and takes nothing when Redis is unreachable', async () => {
    const withoutRedis = await createApp(AppModule.register({ ...apiConfig(db.url, 2), redisUrl: 'redis://127.0.0.1:1' }))
    await withoutRedis.init()
    onTestFinished(() => withoutRedis.close())
    const dropId = await aRedisDrop(1)

    const started = Date.now()
    expect((await purchase(dropId, await aBuyer(), 'key-00000001', withoutRedis)).status).toBe(500)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(await slotsHeldIn(db, dropId)).toEqual([])
  })

  it('gives up before an insert that could commit after the deadline, and gives back the slot and the claim', async () => {
    const dropId = await aRedisDrop(1)
    const drop = await app.get(DropsRepository).find(dropId)
    if (!drop) throw new Error('the drop was not created')
    const buyer = await aBuyer()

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
    const buyer = await aBuyer()
    const held = await purchase(dropId, buyer)
    if (held.answer.outcome !== 'held') throw new Error('the buyer got no hold')
    await app.inject({
      method: 'POST',
      url: `/reservations/${held.answer.reservation.id}/cancel`,
      headers: { authorization: `Bearer ${tokens.sign(buyer)}` },
    })
    await redis.hdel(slotKeys(dropId).claims, buyer.accountId)

    expect(await purchase(dropId, buyer)).toMatchObject({ status: 200, answer: { outcome: 'replay', reservation: { status: 'cancelled' } } })
    expect(await freeSlots(redis, dropId)).toEqual([1])
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await purchase(dropId, await aBuyer())).toMatchObject({ status: 201, answer: { outcome: 'held' } })
  })

  it('keeps a slot given back twice in the set once, so it sells once', async () => {
    const dropId = await aRedisDrop(1)
    const holder = await aBuyer()
    const held = await purchase(dropId, holder)
    if (held.answer.outcome !== 'held') throw new Error('the first buyer got no hold')

    const cancelled = await app.inject({
      method: 'POST',
      url: `/reservations/${held.answer.reservation.id}/cancel`,
      headers: { authorization: `Bearer ${tokens.sign(holder)}` },
    })
    await app.get(DropSlots).giveBack(dropId, [1])

    expect(cancelled.json<CancelAnswer>()).toMatchObject({ outcome: 'cancelled' })
    expect(await freeSlots(redis, dropId)).toEqual([1])
    const answers = await Promise.all([purchase(dropId, await aBuyer()), purchase(dropId, await aBuyer())])
    expect(answers.map((answer) => answer.answer.outcome).sort()).toEqual(['held', 'sold_out'])
  })
})

describe.each([
  ['as migrated', false],
  ['with the account index created after the slot index', true],
])('two requests from one account racing to insert the same claimed slot, %s', (_, accountIndexLast) => {
  it('are answered as one hold and its replay, never as a slot conflict', async () => {
    const database = accountIndexLast ? await createTestDatabase() : db
    if (accountIndexLast) {
      onTestFinished(() => database.drop())
      await database.pool.query('DROP INDEX reservations_one_per_account')
      await database.pool.query('CREATE UNIQUE INDEX reservations_one_per_account ON reservations (drop_id, account_id)')
    }
    const api = accountIndexLast ? await startApi(database, 4) : app
    if (accountIndexLast) onTestFinished(() => api.close())
    const dropId = await aRedisDrop(3, slotsUpTo(3), api)
    const buyer = await aBuyer(database)
    const unlock = await lockingTheDrop(database, dropId)

    const answers = Promise.all([purchase(dropId, buyer, 'key-00000001', api), purchase(dropId, buyer, 'key-00000001', api)])
    await untilInsertsWait(database, 2)
    await unlock()

    expect((await answers).map((answer) => answer.status).sort()).toEqual([200, 201])
    const [held] = await slotsHeldIn(database, dropId)
    expect(await freeSlots(redis, dropId)).toEqual(slotsUpTo(3).filter((slot) => slot !== held))
    expect(await pendingSlots(redis, dropId)).toEqual([])
    expect(await redis.hget(slotKeys(dropId).claims, buyer.accountId)).toBe(String(held))
  })
})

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
