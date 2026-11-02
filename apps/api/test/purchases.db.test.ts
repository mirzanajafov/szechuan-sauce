import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { PurchaseAnswer } from '@szechuan/contracts'
import { Redis } from 'ioredis'
import pg from 'pg'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { isDatabaseBusy } from '../src/database/database.ts'
import type { Approach } from '../src/drops/drop-status.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { ForUpdateGate } from '../src/purchases/for-update.gate.ts'
import { NaiveGate } from '../src/purchases/naive.gate.ts'
import { OptimisticGate } from '../src/purchases/optimistic.gate.ts'
import { type SessionClaims, SessionTokens } from '../src/sessions/session-tokens.ts'
import { DropSlots } from '../src/slots/drop-slots.ts'
import { aDrop, apiConfig, sessionKeys } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { availableIn, insertBuyers } from './support/fixtures.ts'
import { freeSlots, loadSlots, slotsUpTo } from './support/slots.ts'

let db: TestDatabase
let app: NestFastifyApplication
let drops: DropsRepository
const tokens = new SessionTokens(sessionKeys)

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  app = await createApp(AppModule.register(apiConfig(db.url)))
  await app.init()
  drops = app.get(DropsRepository)
  return () => app.close()
})

async function aBuyer(): Promise<SessionClaims> {
  const [buyer] = await insertBuyers(db.pool, 1)
  if (!buyer) throw new Error('inserting a buyer returned no session')
  return buyer
}

async function purchase(dropId: number, buyer: SessionClaims, key = 'key-00000001', authorization = `Bearer ${tokens.sign(buyer)}`) {
  const response = await app.inject({ method: 'POST', url: `/drops/${String(dropId)}/purchase`, headers: { authorization, 'idempotency-key': key } })
  return { status: response.statusCode, answer: response.json<PurchaseAnswer>(), retryAfter: response.headers['retry-after'] }
}

describe.each<Approach>(['naive', 'update', 'for_update', 'optimistic', 'redis'])('buying under %s', (approach) => {
  async function aDropOf(stock: number, holdSeconds = 10): Promise<number> {
    const dropId = await drops.create(aDrop({ approach, stock, holdSeconds }))
    if (approach === 'redis') await loadSlots(app.get(Redis), dropId, slotsUpTo(stock))
    return dropId
  }

  async function unitsLeft(dropId: number): Promise<number> {
    return approach === 'redis' ? (await freeSlots(app.get(Redis), dropId)).length : availableIn(db.pool, dropId)
  }

  async function end(dropId: number): Promise<void> {
    await db.pool.query(`UPDATE drops SET status = 'ended', ended_at = now() WHERE id = $1`, [dropId])
    if (approach === 'redis') await app.get(DropSlots).markEnded(dropId)
  }

  it('holds a unit for a new buyer, and answers a retry with the same key with the same hold', async () => {
    const dropId = await aDropOf(3, 30)
    const buyer = await aBuyer()

    const first = await purchase(dropId, buyer)
    const retry = await purchase(dropId, buyer)

    expect(first).toMatchObject({ status: 201, answer: { outcome: 'held', reservation: { status: 'held', idempotencyKey: 'key-00000001' } } })
    expect(retry).toEqual({ ...first, status: 200, answer: { ...first.answer, outcome: 'replay' } })
    const holds = await db.pool.query<{ seconds: number }>(
      'SELECT extract(epoch FROM expires_at - created_at)::float AS seconds FROM reservations WHERE drop_id = $1',
      [dropId],
    )
    expect(holds.rows.map((hold) => hold.seconds)).toEqual([expect.closeTo(30, 1)])
    expect(await unitsLeft(dropId)).toBe(2)
  })

  it('names the existing hold to the same account with another key, and takes no second unit', async () => {
    const dropId = await aDropOf(3)
    const buyer = await aBuyer()

    await purchase(dropId, buyer, 'key-00000001')
    const second = await purchase(dropId, buyer, 'key-00000002')

    expect(second).toMatchObject({ status: 409, answer: { outcome: 'already_reserved', reservation: { idempotencyKey: 'key-00000001' } } })
    expect(await unitsLeft(dropId)).toBe(2)
  })

  it('answers two requests sent at once with one key as one hold and its replay', async () => {
    const dropId = await aDropOf(3)
    const buyer = await aBuyer()

    const answers = await Promise.all([purchase(dropId, buyer), purchase(dropId, buyer)])

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 201])
    expect(await unitsLeft(dropId)).toBe(2)
  })

  it('says sold out but not final while holds may still come back, and final once the drop has ended', async () => {
    const dropId = await aDropOf(1)
    await purchase(dropId, await aBuyer())
    const late = await aBuyer()

    const open = await purchase(dropId, late)
    await end(dropId)
    const ended = await purchase(dropId, late, 'key-00000002')

    expect(open).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: false } })
    expect(ended).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
  })
})

describe('the rules around every approach', () => {
  it('tells a buyer who presses before the start when it starts', async () => {
    const startsAt = new Date(Date.now() + 60_000)
    const dropId = await drops.create(aDrop({ approach: 'update', startsAt, endsAt: new Date(startsAt.getTime() + 120_000) }))

    expect(await purchase(dropId, await aBuyer())).toMatchObject({ status: 409, answer: { outcome: 'not_started', startsAt: startsAt.toISOString() } })
  })

  it('still answers a retry after the end with the hold, and tells anyone without one that the drop has ended', async () => {
    const dropId = await drops.create(aDrop({ approach: 'update', stock: 5, endsAt: new Date(Date.now() + 1000) }))
    const holder = await aBuyer()
    await purchase(dropId, holder)
    await new Promise((resolve) => setTimeout(resolve, 1100))

    expect(await purchase(dropId, holder)).toMatchObject({ status: 200, answer: { outcome: 'replay' } })
    expect(await purchase(dropId, await aBuyer())).toMatchObject({ status: 409, answer: { outcome: 'ended' } })
  })

  it('refuses a drop with a waiting room to everyone, since nobody can be admitted yet', async () => {
    const dropId = await drops.create(aDrop({ approach: 'update', room: true, admissionRate: 100 }))

    expect(await purchase(dropId, await aBuyer())).toMatchObject({ status: 403, answer: { outcome: 'not_admitted' } })
  })

  it.each([
    ['no token', ''],
    ['a token without its scheme', 'not-a-token'],
    ['a forged token', 'Bearer k1.eyJwdXJwb3NlIjoic2Vzc2lvbiJ9.forged'],
  ])('refuses a request with %s', async (_, authorization) => {
    const dropId = await drops.create(aDrop({ approach: 'update' }))

    expect((await purchase(dropId, await aBuyer(), 'key-00000001', authorization)).status).toBe(401)
  })

  it('accepts the bearer scheme written in any case', async () => {
    const dropId = await drops.create(aDrop({ approach: 'update' }))
    const buyer = await aBuyer()

    expect((await purchase(dropId, buyer, 'key-00000001', `bearer ${tokens.sign(buyer)}`)).status).toBe(201)
  })

  it.each([
    ['too short', 'key-1'],
    ['too long', 'k'.repeat(65)],
    ['with a space', 'key with space'],
  ])('refuses an idempotency key that is %s', async (_, key) => {
    const dropId = await drops.create(aDrop({ approach: 'update' }))

    expect((await purchase(dropId, await aBuyer(), key)).status).toBe(400)
  })

  it('answers 404 for a drop that does not exist', async () => {
    expect((await purchase(999_999, await aBuyer())).status).toBe(404)
  })

  it.each<Approach>(['update', 'for_update', 'optimistic'])(
    'answers busy with Retry-After under %s when the hot row stays locked past the statement timeout, and takes nothing',
    async (approach) => {
      const dropId = await drops.create(aDrop({ approach, stock: 2 }))
      const buyer = await aBuyer()
      const locker = await db.pool.connect()
      try {
        await locker.query('BEGIN')
        await locker.query('SELECT available FROM drop_stock WHERE drop_id = $1 FOR UPDATE', [dropId])

        expect(await purchase(dropId, buyer)).toMatchObject({ status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 }, retryAfter: '1' })
      } finally {
        await locker.query('ROLLBACK')
        locker.release()
      }
      expect(await availableIn(db.pool, dropId)).toBe(2)
    },
  )

  it('counts a pool that had no connection free within its wait as busy', async () => {
    const pool = new pg.Pool({ connectionString: db.url, max: 1, connectionTimeoutMillis: 50 })
    const held = await pool.connect()
    try {
      await expect(pool.connect()).rejects.toSatisfy(isDatabaseBusy)
    } finally {
      held.release()
      await pool.end()
    }
  })

  it.each([
    ['naive', NaiveGate],
    ['for_update', ForUpdateGate],
    ['optimistic', OptimisticGate],
  ] as const)('lets %s give up instead of committing a hold after its deadline', async (approach, gate) => {
    const dropId = await drops.create(aDrop({ approach, stock: 2 }))
    const drop = await drops.find(dropId)
    if (!drop) throw new Error('the drop was not created')

    const outcome = await app.get(gate).purchase({
      drop,
      accountId: (await aBuyer()).accountId,
      idempotencyKey: 'key-00000001',
      reservationId: randomUUID(),
      deadline: Date.now() - 1,
    })

    expect(outcome).toEqual({ kind: 'gave_up' })
    expect(await availableIn(db.pool, dropId)).toBe(2)
  })
})
