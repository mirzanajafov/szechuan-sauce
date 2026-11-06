import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { checkRun, createChangeSlot, dropChangeSlot, type Verdict } from '@szechuan/invariants'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { sweepBatch } from '../src/reservations/expiry-sweeper.ts'
import { Releases } from '../src/reservations/releases.ts'
import { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import { slotKeys } from '../src/slots/drop-slots.ts'
import { startInstances } from './support/apps.ts'
import { aDrop } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertBuyers, insertHold, insertPendingPayment } from './support/fixtures.ts'
import { runSale, type Sale, saleTimeoutMs } from './support/sales.ts'
import { freeSlots, slotsUpTo } from './support/slots.ts'

let db: TestDatabase
let instances: NestFastifyApplication[]

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  instances = await startInstances(db, 4)
  return async () => {
    await Promise.all(instances.map((app) => app.close()))
  }
})

const invariantsOf = async (run: { check(): Promise<Verdict> }) =>
  (await run.check()).violations.map((violation) => `${violation.invariant} ${violation.message}`)

async function aCleanSale(): Promise<Sale & { toldHold: string }> {
  const sale = await runSale(db, instances, 'update', 200, 20)
  expect((await sale.check()).violations).toEqual([])
  const [hold] = sale.told.holds
  if (!hold) throw new Error('the sale told nobody about a hold')
  return { ...sale, toldHold: hold.reservationId }
}

interface CleanCheckout {
  check(): Promise<Verdict>
  order: string
  expiredHold: string
}

async function aCleanCheckout(): Promise<CleanCheckout> {
  const [app] = instances
  if (!app) throw new Error('a checkout needs an API instance')
  const reservations = app.get(ReservationsRepository)
  const dropId = await app.get(DropsRepository).create(aDrop({ stock: 5 }))
  const changeSlot = `checkout_${randomUUID().replaceAll('-', '')}`
  await createChangeSlot(db.url, changeSlot)
  onTestFinished(() => dropChangeSlot(db.url, changeSlot))
  const [buyer, late] = await insertBuyers(db.pool, 2)
  if (!buyer || !late) throw new Error('inserting the buyers returned no sessions')
  const order = await insertHold(db.pool, dropId, buyer.accountId, 60_000)
  expect(await reservations.confirmPaid(order.id, await insertPendingPayment(db.pool, order.id))).toBe('confirmed')
  const expiredHold = await insertHold(db.pool, dropId, late.accountId, 0)
  expect(await app.get(Releases).expireDue(dropId, sweepBatch)).toBe(1)

  const check = () => checkRun({ databaseUrl: db.url, changeSlot, dropId })
  expect((await check()).violations).toEqual([])
  return { check, order: order.id, expiredHold: expiredHold.id }
}

describe('a clean run corrupted one way at a time, which the check that owns each corruption has to report', () => {
  it('catches a unit added to the counter, from the stream and from the end state', { timeout: saleTimeoutMs }, async () => {
    const sale = await aCleanSale()
    await db.pool.query('UPDATE drop_stock SET available = available + 1 WHERE drop_id = $1', [sale.dropId])

    const messages = await invariantsOf(sale)
    expect(messages).toEqual([expect.stringMatching(/^I2 the counter moved -1 out of step/), 'I2 available 1 and taken 20 add up to 21, not 20, at the end'])
  })

  it('catches a hold a buyer was told about that is gone from Postgres', { timeout: saleTimeoutMs }, async () => {
    const sale = await aCleanSale()
    await db.pool.query('DELETE FROM reservations WHERE id = $1', [sale.toldHold])

    const verdict = await sale.check()
    expect(verdict.violations).toContainEqual({ invariant: 'I4', message: `told hold ${sale.toldHold} is not in Postgres` })
  })

  it('catches a deadline moved after the buyer was told it', { timeout: saleTimeoutMs }, async () => {
    const sale = await aCleanSale()
    const {
      rows: [unreleased],
    } = await db.pool.query<{ id: string }>("SELECT id FROM reservations WHERE id = ANY($1) AND status IN ('held', 'confirmed') LIMIT 1", [
      sale.told.holds.map((hold) => hold.reservationId),
    ])
    if (!unreleased) throw new Error('every hold the sale told a buyer about was released, so none can have its deadline moved')
    await db.pool.query(`UPDATE reservations SET expires_at = expires_at + interval '1 minute' WHERE id = $1`, [unreleased.id])

    const messages = await invariantsOf(sale)
    expect(messages).toEqual([
      `I4 reservation ${unreleased.id} had its deadline moved`,
      expect.stringMatching(new RegExp(`^I4 told hold ${unreleased.id} expires at`)),
    ])
  })

  it('catches a hold confirmed without a payment', { timeout: saleTimeoutMs }, async () => {
    const sale = await aCleanSale()
    await db.pool.query(`UPDATE reservations SET status = 'confirmed', confirmed_at = clock_timestamp() WHERE id = $1`, [sale.toldHold])

    const verdict = await sale.check()
    expect(verdict.violations).toEqual([{ invariant: 'I4', message: `reservation ${sale.toldHold} is confirmed without a succeeded payment` }])
  })

  it('catches a confirmed order deleted with its payment, from the stream and from the counter', async () => {
    const checkout = await aCleanCheckout()
    await db.pool.query('WITH payment AS (DELETE FROM payments WHERE reservation_id = $1) DELETE FROM reservations WHERE id = $1', [checkout.order])

    const invariants = await invariantsOf(checkout)
    expect(invariants).toContain(`stream reservation ${checkout.order} was deleted`)
    expect(invariants).toContainEqual(expect.stringMatching(/^I2 the counter moved 1 out of step/))
  })

  it('catches an expired hold turned into an order, from the stream, the counter and the missing payment', async () => {
    const checkout = await aCleanCheckout()
    await db.pool.query(
      `UPDATE reservations SET status = 'confirmed', released_at = NULL, confirmed_at = expires_at - interval '1 millisecond' WHERE id = $1`,
      [checkout.expiredHold],
    )

    const invariants = await invariantsOf(checkout)
    expect(invariants).toContain(`I4 reservation ${checkout.expiredHold} went from expired to confirmed and was written again after it had ended`)
    expect(invariants).toContainEqual(expect.stringMatching(/^I2 the counter moved -1 out of step/))
    expect(invariants).toContain(`I4 reservation ${checkout.expiredHold} is confirmed without a succeeded payment`)
  })
})

describe('a clean redis run corrupted one way at a time, which the check that owns each corruption has to report', () => {
  async function aCleanRedisSale(database: TestDatabase, apis: NestFastifyApplication[]): Promise<Sale & { redis: Redis; held: number[] }> {
    const sale = await runSale(database, apis, 'redis', 10, 20)
    expect((await sale.check()).violations).toEqual([])
    const [first] = apis
    if (!first) throw new Error('a sale needs an API instance')
    const redis = first.get(Redis)
    const free = new Set(await freeSlots(redis, sale.dropId))
    const held = slotsUpTo(20).filter((slot) => !free.has(slot))
    expect(held).toHaveLength(10)
    return { ...sale, redis, held }
  }

  it('catches a held slot put back into the free set, from the end state', { timeout: saleTimeoutMs }, async () => {
    const sale = await aCleanRedisSale(db, instances)
    const [slot = 0] = sale.held
    await sale.redis.sadd(slotKeys(sale.dropId).free, slot)

    expect(await invariantsOf(sale)).toContain(`I2 slot ${String(slot)} is taken but in Redis's free set`)
  })

  it('catches a free slot taken out of the set, from the end state', { timeout: saleTimeoutMs }, async () => {
    const sale = await aCleanRedisSale(db, instances)
    const [slot = 0] = await freeSlots(sale.redis, sale.dropId)
    await sale.redis.srem(slotKeys(sale.dropId).free, slot)

    expect(await invariantsOf(sale)).toContain(`I2 slot ${String(slot)} is free but missing from Redis's free set`)
  })

  it('catches two holds given one slot in a copy without the slot index, from the stream', { timeout: saleTimeoutMs }, async () => {
    const bare = await createTestDatabase()
    onTestFinished(() => bare.drop())
    await bare.pool.query('DROP INDEX reservations_one_holder_per_slot')
    const apis = await startInstances(bare, 4)
    onTestFinished(async () => {
      await Promise.all(apis.map((app) => app.close()))
    })
    const sale = await aCleanRedisSale(bare, apis)
    const [kept = 0, moved = 0] = sale.held
    const { rows } = await bare.pool.query<{ id: string }>('UPDATE reservations SET slot = $2 WHERE drop_id = $1 AND slot = $3 RETURNING id', [
      sale.dropId,
      kept,
      moved,
    ])

    expect(await invariantsOf(sale)).toContain(`I1 slot ${String(kept)} is held twice, the second time by reservation ${rows[0]?.id ?? ''}`)
  })
})
