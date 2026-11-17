import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { PurchaseAnswer } from '@szechuan/contracts'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import type { Approach } from '../src/drops/drop-status.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { QueueConsumer } from '../src/queue/queue-consumer.ts'
import { Admissions } from '../src/room/admissions.ts'
import { roomKeys } from '../src/room/line-scripts.ts'
import type { SessionClaims } from '../src/sessions/session-tokens.ts'
import { startWorker } from './support/apps.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertBuyers } from './support/fixtures.ts'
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

async function purchase(dropId: number, buyer: SessionClaims, admission?: string, key = 'key-00000001') {
  const response = await app.inject({
    method: 'POST',
    url: `/drops/${String(dropId)}/purchase`,
    headers: { authorization: `Bearer ${signed(buyer)}`, 'idempotency-key': key, ...(admission === undefined ? {} : { admission }) },
  })
  return { status: response.statusCode, answer: response.json<PurchaseAnswer>() }
}

const inTheRoom = async (dropId: number, accountId: string) => (await redis.zscore(roomKeys(dropId).outstanding, accountId)) !== null

describe('a purchase behind the room', () => {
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
    expect(await inTheRoom(dropId, buyer.accountId)).toBe(false)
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

  it("takes a queue buyer out of outstanding when the consumer decides the request, not when it's queued", async () => {
    const dropId = await aRoomDrop('queue', 5)
    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('a buyer was inserted')

    expect((await purchase(dropId, buyer, await admitted(dropId, buyer))).answer.outcome).toBe('queued')
    expect(await inTheRoom(dropId, buyer.accountId)).toBe(true)

    const worker = await startWorker(db)
    onTestFinished(() => worker.close())
    const consumer = worker.get(QueueConsumer)
    await until('the consumer to take the buyer out of the room', async () => {
      await consumer.tick()
      return !(await inTheRoom(dropId, buyer.accountId))
    })
  })
})
