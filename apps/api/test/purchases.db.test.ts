import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { Database, isDatabaseBusy } from '../src/database/database.ts'
import type { Approach } from '../src/drops/drop-status.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { RateLimits } from '../src/limits/rate-limits.ts'
import { ForUpdateGate } from '../src/purchases/for-update.gate.ts'
import { NaiveGate } from '../src/purchases/naive.gate.ts'
import { OptimisticGate } from '../src/purchases/optimistic.gate.ts'
import { DropSlots } from '../src/slots/drop-slots.ts'
import { aDrop, apiConfig, databaseConfig } from './support/builders.ts'
import { aPool, createTestDatabase, type TestDatabase } from './support/database.ts'
import { aBuyer, availableIn, deadlinesAround } from './support/fixtures.ts'
import { purchase, signed } from './support/requests.ts'
import { freeSlots, loadSlots, slotsUpTo } from './support/slots.ts'

let db: TestDatabase
let app: NestFastifyApplication
let drops: DropsRepository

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

describe.each<Approach>(['naive', 'update', 'for_update', 'optimistic', 'redis'])('buying under %s', (approach) => {
  async function aDropOf(stock: number, holdSeconds = 10): Promise<number> {
    const dropId = await drops.create(aDrop({ approach, stock, holdSeconds }))
    if (approach === 'redis') await loadSlots(db.pool, app.get(Redis), dropId, slotsUpTo(stock))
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
    const holdSeconds = 30
    const dropId = await aDropOf(3, holdSeconds)
    const buyer = await aBuyer(db.pool)

    const [first, deadlines] = await deadlinesAround(db.pool, holdSeconds, () => purchase(app, dropId, buyer))
    const retry = await purchase(app, dropId, buyer)

    expect(first).toMatchObject({ status: 201, answer: { outcome: 'held', reservation: { status: 'held', idempotencyKey: 'key-00000001' } } })
    expect(retry).toEqual({ ...first, status: 200, answer: { ...first.answer, outcome: 'replay' } })
    const holds = await db.pool.query<{ expires_at: Date }>('SELECT expires_at FROM reservations WHERE drop_id = $1', [dropId])
    expect(holds.rows).toHaveLength(1)
    expect(holds.rows[0]?.expires_at.getTime()).toBeGreaterThanOrEqual(deadlines.earliest)
    expect(holds.rows[0]?.expires_at.getTime()).toBeLessThanOrEqual(deadlines.latest)
    expect(first.answer).toMatchObject({ reservation: { expiresAt: holds.rows[0]?.expires_at.toISOString() } })
    expect(await unitsLeft(dropId)).toBe(2)
  })

  it('names the existing hold to the same account with another key, and takes no second unit', async () => {
    const dropId = await aDropOf(3)
    const buyer = await aBuyer(db.pool)

    await purchase(app, dropId, buyer, 'key-00000001')
    const second = await purchase(app, dropId, buyer, 'key-00000002')

    expect(second).toMatchObject({ status: 409, answer: { outcome: 'already_reserved', reservation: { idempotencyKey: 'key-00000001' } } })
    expect(await unitsLeft(dropId)).toBe(2)
  })

  it('answers two requests sent at once with one key as one hold and its replay', async () => {
    const dropId = await aDropOf(3)
    const buyer = await aBuyer(db.pool)

    const answers = await Promise.all([purchase(app, dropId, buyer), purchase(app, dropId, buyer)])

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 201])
    expect(await unitsLeft(dropId)).toBe(2)
  })

  it('says sold out but not final while holds may still come back, and final once the drop has ended', async () => {
    const dropId = await aDropOf(1)
    await purchase(app, dropId, await aBuyer(db.pool))
    const late = await aBuyer(db.pool)

    const open = await purchase(app, dropId, late)
    await end(dropId)
    const ended = await purchase(app, dropId, late, 'key-00000002')

    expect(open).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: false } })
    expect(ended).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
  })
})

describe('the rules around every approach', () => {
  it('tells a buyer who presses before the start when it starts', async () => {
    const startsAt = new Date(Date.now() + 60_000)
    const dropId = await drops.create(aDrop({ approach: 'update', startsAt, endsAt: new Date(startsAt.getTime() + 120_000) }))

    expect(await purchase(app, dropId, await aBuyer(db.pool))).toMatchObject({
      status: 409,
      answer: { outcome: 'not_started', startsAt: startsAt.toISOString() },
    })
  })

  it('tells a buyer whose press arrived before the start that it is early, even when counting it against the limits ends after the start', async () => {
    const startsAt = new Date(Date.now() + 1000)
    const dropId = await drops.create(aDrop({ approach: 'update', stock: 3, startsAt, endsAt: new Date(startsAt.getTime() + 120_000) }))
    const buyer = await aBuyer(db.pool)
    const limits = app.get(RateLimits)
    const count = limits.purchase.bind(limits)
    let countedAt = 0
    const counts = vi.spyOn(limits, 'purchase').mockImplementation(async (accountId, address) => {
      await new Promise((resolve) => setTimeout(resolve, startsAt.getTime() + 50 - Date.now()))
      countedAt = Date.now()
      return count(accountId, address)
    })
    onTestFinished(() => {
      counts.mockRestore()
    })
    const sentAt = Date.now()

    const answer = await purchase(app, dropId, buyer)

    expect(sentAt).toBeLessThan(startsAt.getTime())
    expect(countedAt).toBeGreaterThan(startsAt.getTime())
    expect(answer).toMatchObject({ status: 409, answer: { outcome: 'not_started', startsAt: startsAt.toISOString() } })
    expect(await availableIn(db.pool, dropId)).toBe(3)
  })

  it('still answers a retry after the end with the hold, and tells anyone without one that the drop has ended', async () => {
    const dropId = await drops.create(aDrop({ approach: 'update', stock: 5, endsAt: new Date(Date.now() + 1000) }))
    const holder = await aBuyer(db.pool)
    await purchase(app, dropId, holder)
    await new Promise((resolve) => setTimeout(resolve, 1100))

    expect(await purchase(app, dropId, holder)).toMatchObject({ status: 200, answer: { outcome: 'replay' } })
    expect(await purchase(app, dropId, await aBuyer(db.pool))).toMatchObject({ status: 409, answer: { outcome: 'ended' } })
  })

  it('refuses a drop with a waiting room to everyone, since nobody can be admitted yet', async () => {
    const dropId = await drops.create(aDrop({ approach: 'update', room: true, admissionRate: 100 }))

    expect(await purchase(app, dropId, await aBuyer(db.pool))).toMatchObject({ status: 403, answer: { outcome: 'not_admitted' } })
  })

  it.each([
    ['no token', ''],
    ['a token without its scheme', 'not-a-token'],
    ['a forged token', 'Bearer k1.eyJwdXJwb3NlIjoic2Vzc2lvbiJ9.forged'],
  ])('refuses a request with %s', async (_, authorization) => {
    const dropId = await drops.create(aDrop({ approach: 'update' }))

    expect((await purchase(app, dropId, await aBuyer(db.pool), 'key-00000001', authorization)).status).toBe(401)
  })

  it('accepts the bearer scheme written in any case', async () => {
    const dropId = await drops.create(aDrop({ approach: 'update' }))
    const buyer = await aBuyer(db.pool)

    expect((await purchase(app, dropId, buyer, 'key-00000001', `bearer ${signed(buyer)}`)).status).toBe(201)
  })

  it.each([
    ['too short', 'key-1'],
    ['too long', 'k'.repeat(65)],
    ['with a space', 'key with space'],
  ])('refuses an idempotency key that is %s', async (_, key) => {
    const dropId = await drops.create(aDrop({ approach: 'update' }))

    expect((await purchase(app, dropId, await aBuyer(db.pool), key)).status).toBe(400)
  })

  it('answers 404 for a drop that does not exist', async () => {
    expect((await purchase(app, 999_999, await aBuyer(db.pool))).status).toBe(404)
  })

  it.each<Approach>(['update', 'for_update', 'optimistic'])(
    'answers busy with Retry-After under %s when the hot row stays locked past the statement timeout, and takes nothing',
    async (approach) => {
      const dropId = await drops.create(aDrop({ approach, stock: 2 }))
      const buyer = await aBuyer(db.pool)
      const locker = await db.pool.connect()
      try {
        await locker.query('BEGIN')
        await locker.query('SELECT available FROM drop_stock WHERE drop_id = $1 FOR UPDATE', [dropId])

        expect(await purchase(app, dropId, buyer)).toMatchObject({ status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 }, retryAfter: '1' })
      } finally {
        await locker.query('ROLLBACK')
        locker.release()
      }
      expect(await availableIn(db.pool, dropId)).toBe(2)
    },
  )

  it('counts a pool that had no connection free within its wait as busy', async () => {
    const pool = aPool(db.url, { max: 1, connectionTimeoutMillis: 50 })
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
      accountId: (await aBuyer(db.pool)).accountId,
      idempotencyKey: 'key-00000001',
      reservationId: randomUUID(),
      deadline: Date.now() - 1,
    })

    expect(outcome).toEqual({ kind: 'gave_up' })
    expect(await availableIn(db.pool, dropId)).toBe(2)
  })

  it('throws away a connection the server ended under optimistic, so the request waiting for the pool gets a live one', async () => {
    const database = new Database(databaseConfig(db.url, 1))
    onTestFinished(() => database.onApplicationShutdown())
    const gate = new OptimisticGate(database)
    const dropId = await drops.create(aDrop({ approach: 'optimistic', stock: 2 }))
    const drop = await drops.find(dropId)
    if (!drop) throw new Error('the drop was not created')
    const [first, second] = [await aBuyer(db.pool), await aBuyer(db.pool)]
    const buying = ({ accountId }: { accountId: string }) =>
      gate
        .purchase({ drop, accountId, idempotencyKey: 'key-00000001', reservationId: randomUUID(), deadline: Date.now() + 30_000 })
        .catch((error: unknown) => error)
    const locker = await db.pool.connect()
    let waiting: Promise<unknown>
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT available FROM drop_stock WHERE drop_id = $1 FOR UPDATE', [dropId])
      const ended = buying(first)
      waiting = buying(second)
      const blocked = await vi.waitFor(async () => {
        const { rows } = await db.pool.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'WITH taken AS%'",
        )
        const [waiter] = rows
        if (!waiter) throw new Error('the first purchase is not waiting on the stock row yet')
        return waiter.pid
      })
      await db.pool.query('SELECT pg_terminate_backend($1, 5000)', [blocked])

      expect(await ended).toMatchObject({ code: '57P01' })
    } finally {
      await locker.query('ROLLBACK')
      locker.release()
    }
    expect(await waiting).toMatchObject({ kind: 'created' })
  })
})
