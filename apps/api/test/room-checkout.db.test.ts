import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { PurchaseAnswer } from '@szechuan/contracts'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import type { Approach } from '../src/drops/drop-status.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { QueueConsumer } from '../src/queue/queue-consumer.ts'
import { Admissions } from '../src/room/admissions.ts'
import { roomKeys } from '../src/room/line-scripts.ts'
import type { SessionClaims } from '../src/sessions/session-tokens.ts'
import { botMutants } from './mutants/bots.ts'
import { startWorker } from './support/apps.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertBuyers } from './support/fixtures.ts'
import { overridden } from './support/overridden.ts'
import { signed } from './support/requests.ts'
import { until } from './support/until.ts'

let db: TestDatabase
let app: NestFastifyApplication
let redis: Redis
let admissions: Admissions

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  app = await createApp(AppModule.register(apiConfig(db.url)))
  await app.init()
  redis = app.get(Redis)
  admissions = app.get(Admissions)
  return () => app.close()
})

const aRoomDrop = async (approach: Approach = 'update', stock = 5) => {
  const dropId = await app.get(DropsRepository).create(aDrop({ room: true, admissionRate: 100, approach, stock }))
  onTestFinished(async () => {
    await db.pool.query(`UPDATE drops SET status = 'settled' WHERE id = $1`, [dropId])
  })
  return dropId
}

async function admitted(dropId: number, buyer: SessionClaims, expiresAt = Date.now() + 10_000): Promise<string> {
  await redis.zadd(roomKeys(dropId).outstanding, String(expiresAt), buyer.accountId)
  return admissions.sign(dropId, buyer, expiresAt)
}

async function purchase(dropId: number, buyer: SessionClaims, admission?: string, key = 'key-00000001', through = app) {
  const response = await through.inject({
    method: 'POST',
    url: `/drops/${String(dropId)}/purchase`,
    headers: { authorization: `Bearer ${signed(buyer)}`, 'idempotency-key': key, ...(admission === undefined ? {} : { admission }) },
  })
  return { status: response.statusCode, answer: response.json<PurchaseAnswer>() }
}

const inTheRoom = async (dropId: number, accountId: string) => (await redis.zscore(roomKeys(dropId).outstanding, accountId)) !== null

describe('the bot mutant M14, any admission', () => {
  let admitsAnySession: NestFastifyApplication

  beforeAll(async () => {
    admitsAnySession = await overridden(AppModule.register(apiConfig(db.url)), [botMutants.M14], { logger: false })
    await admitsAnySession.init()
    return () => admitsAnySession.close()
  })

  it("lets a buyer hold on another account's admission, which the defended purchase refuses", async () => {
    const dropId = await aRoomDrop()
    const [bot, twin] = await insertBuyers(db.pool, 2)
    if (!bot || !twin) throw new Error('two buyers were inserted')
    const botsAdmission = await admitted(dropId, bot)

    expect(await purchase(dropId, twin, botsAdmission)).toEqual({ status: 403, answer: { outcome: 'not_admitted' } })
    expect(await purchase(dropId, twin, botsAdmission, 'key-00000002', admitsAnySession)).toMatchObject({ status: 201, answer: { outcome: 'held' } })
  })
})

describe('a purchase behind the room', () => {
  it('refuses an admission signed for the same account in another session', async () => {
    const dropId = await aRoomDrop()
    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('a buyer was inserted')
    await admitted(dropId, buyer)
    const otherSession = admissions.sign(dropId, { ...buyer, sessionId: randomUUID() }, Date.now() + 10_000)

    expect(await purchase(dropId, buyer, otherSession)).toEqual({ status: 403, answer: { outcome: 'not_admitted' } })
  })

  it('holds and answers a purchase on a room drop while Redis is down, since the admission is a signed token', async () => {
    const withoutRedis = await createApp(AppModule.register({ ...apiConfig(db.url), redisUrl: 'redis://127.0.0.1:1' }))
    await withoutRedis.init()
    onTestFinished(() => withoutRedis.close())
    const dropId = await aRoomDrop()
    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('a buyer was inserted')
    const admission = admissions.sign(dropId, buyer, Date.now() + 10_000)

    const response = await withoutRedis.inject({
      method: 'POST',
      url: `/drops/${String(dropId)}/purchase`,
      headers: { authorization: `Bearer ${signed(buyer)}`, 'idempotency-key': 'key-00000001', admission },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json<PurchaseAnswer>().outcome).toBe('held')
  })

  it('ignores the Admission header on a drop without a room and never touches its room keys', async () => {
    const dropId = await app.get(DropsRepository).create(aDrop({ stock: 5 }))
    onTestFinished(async () => {
      await db.pool.query(`UPDATE drops SET status = 'settled' WHERE id = $1`, [dropId])
    })
    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('a buyer was inserted')
    const zrem = vi.spyOn(redis, 'zrem')
    const zadd = vi.spyOn(redis, 'zadd')
    onTestFinished(() => {
      zrem.mockRestore()
      zadd.mockRestore()
    })

    expect((await purchase(dropId, buyer, 'not an admission')).answer.outcome).toBe('held')
    expect([zrem.mock.calls, zadd.mock.calls]).toEqual([[], []])
  })

  it('needs an admission for the caller, the drop and the moment, and is not_admitted without one', async () => {
    const dropId = await aRoomDrop()
    const other = await aRoomDrop()
    const [buyer, someone] = await insertBuyers(db.pool, 2)
    if (!buyer || !someone) throw new Error('two buyers were inserted')

    expect(await purchase(dropId, buyer)).toEqual({ status: 403, answer: { outcome: 'not_admitted' } })
    expect((await purchase(dropId, buyer, await admitted(dropId, someone))).answer).toEqual({ outcome: 'not_admitted' })
    expect((await purchase(dropId, buyer, await admitted(other, buyer))).answer).toEqual({ outcome: 'not_admitted' })
    expect((await purchase(dropId, buyer, await admitted(dropId, buyer, Date.now() - 1))).answer).toEqual({ outcome: 'not_admitted' })
    expect((await purchase(dropId, buyer, signed(buyer))).answer).toEqual({ outcome: 'not_admitted' })
  })

  it('holds a unit with a valid admission, and takes the buyer out of outstanding once the hold has committed', async () => {
    const dropId = await aRoomDrop()
    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('a buyer was inserted')
    const admission = await admitted(dropId, buyer)

    const { status, answer } = await purchase(dropId, buyer, admission)
    expect(status).toBe(201)
    expect(answer.outcome).toBe('held')
    await until('the buyer to leave the room', async () => !(await inTheRoom(dropId, buyer.accountId)))
    expect((await purchase(dropId, buyer, admission)).answer.outcome).toBe('replay')
  })

  it('keeps a buyer told sold_out but not final in outstanding, since a hold may still come back to them', async () => {
    const dropId = await aRoomDrop('update', 1)
    const [first, second] = await insertBuyers(db.pool, 2)
    if (!first || !second) throw new Error('two buyers were inserted')
    expect((await purchase(dropId, first, await admitted(dropId, first))).answer.outcome).toBe('held')

    expect((await purchase(dropId, second, await admitted(dropId, second))).answer).toEqual({ outcome: 'sold_out', final: false })
    expect(await inTheRoom(dropId, second.accountId)).toBe(true)
  })

  it('lets the consumer decide a room queue buyer while Redis is down, since the entry in outstanding lapses on its own', async () => {
    const dropId = await aRoomDrop('queue', 5)
    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('a buyer was inserted')
    expect((await purchase(dropId, buyer, await admitted(dropId, buyer))).answer.outcome).toBe('queued')

    const withoutRedis = await startWorker(db, { redisUrl: 'redis://127.0.0.1:1' })
    onTestFinished(() => withoutRedis.close())
    const consumer = withoutRedis.get(QueueConsumer)
    await until('the consumer to decide the request', async () => {
      await consumer.tick()
      const { rows } = await db.pool.query<{ status: string }>('SELECT status FROM purchase_requests WHERE drop_id = $1', [dropId])
      return rows[0]?.status === 'reserved'
    })
  })

  it("keeps a queue buyer counted in outstanding until the drop's end while the request waits, and takes it out when the consumer decides", async () => {
    const dropId = await aRoomDrop('queue', 5)
    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('a buyer was inserted')
    const drop = await app.get(DropsRepository).find(dropId)
    if (!drop) throw new Error('the drop was created')

    expect((await purchase(dropId, buyer, await admitted(dropId, buyer))).answer.outcome).toBe('queued')
    await until(
      "the queued buyer's place to last until the drop's end",
      async () => (await redis.zscore(roomKeys(dropId).outstanding, buyer.accountId)) === String(drop.endsAt.getTime()),
    )

    const worker = await startWorker(db)
    onTestFinished(() => worker.close())
    const consumer = worker.get(QueueConsumer)
    await until('the consumer to take the buyer out of the room', async () => {
      await consumer.tick()
      return !(await inTheRoom(dropId, buyer.accountId))
    })
  })
})
