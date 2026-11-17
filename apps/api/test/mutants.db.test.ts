import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { checkRun, createChangeSlot, dropChangeSlot } from '@szechuan/invariants'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Database } from '../src/database/database.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { OptimisticGate } from '../src/purchases/optimistic.gate.ts'
import { UpdateGate } from '../src/purchases/update.gate.ts'
import { QueueRepository } from '../src/queue/queue.repository.ts'
import { sweepBatch } from '../src/reservations/expiry-sweeper.ts'
import { Releases } from '../src/reservations/releases.ts'
import type { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import { SessionTokens } from '../src/sessions/session-tokens.ts'
import { SignedTokens } from '../src/tokens/signed-tokens.ts'
import { ForgetsTheAccount, InsertsWithoutStock, WritesBackWhatItRead } from './mutants/gates.ts'
import { diedBetween, IgnoresTheLine, MarksBeforeItReserves } from './mutants/queue.ts'
import { ConfirmsAnyStatus, ExpiresWithoutGivingBack, SweepsByDeadlineAlone } from './mutants/reservations.ts'
import { startInstances, startWorker, type Swap } from './support/apps.ts'
import { aDrop, databaseConfig, sessionKeys } from './support/builders.ts'
import { aClient, createTestDatabase, type TestDatabase } from './support/database.ts'
import {
  aBuyer,
  availableIn,
  expireHolds,
  insertBuyers,
  insertHold,
  insertOrderPastItsHold,
  insertPendingPayment,
  insertRequests,
  insertReservation,
  requestStatuses,
} from './support/fixtures.ts'
import { purchase } from './support/requests.ts'
import { runSale, saleTimeoutMs, sampledExpiry } from './support/sales.ts'
import { freeSlots, loadSlots, slotsAtTheEnd, slotsUpTo } from './support/slots.ts'
import { sweepTwoHoldsInTurn } from './support/sweeps.ts'

let db: TestDatabase

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

async function instancesWith(database: TestDatabase, swap: Swap, count = 2): Promise<NestFastifyApplication[]> {
  const instances = await startInstances(database, 20, { count, swap })
  onTestFinished(async () => {
    await Promise.all(instances.map((app) => app.close()))
  })
  return instances
}

async function queueWith(Mutant: new () => QueueRepository, stock: number) {
  const worker = await startWorker(db, { swap: [QueueRepository, Mutant] })
  onTestFinished(() => worker.close())
  const dropId = await worker.get(DropsRepository).create(aDrop({ approach: 'queue', stock }))
  const changeSlot = `mutant_${randomUUID().replaceAll('-', '')}`
  await createChangeSlot(db.url, changeSlot)
  onTestFinished(() => dropChangeSlot(db.url, changeSlot))
  return { worker, dropId, queue: worker.get(QueueRepository), client: await aClient(db), check: () => checkRun({ databaseUrl: db.url, changeSlot, dropId }) }
}

function reservationsWith(Reservations: new (database: Database) => ReservationsRepository) {
  const database = new Database(databaseConfig(db.url, 2))
  onTestFinished(() => database.onApplicationShutdown())
  return { database, reservations: new Reservations(database) }
}

describe('mutants, each a safety mechanism broken on purpose, that a run has to catch', () => {
  it('M1: a conditional update that inserts even when it took no unit oversells, and the checker reports I1', { timeout: saleTimeoutMs }, async () => {
    const sale = await runSale(db, await instancesWith(db, [UpdateGate, InsertsWithoutStock]), 'update', 400, 20)

    const verdict = await sale.check()
    expect(verdict.maxOversell).toBeGreaterThan(0)
    expect(verdict.violations.map((violation) => violation.invariant)).toContain('I1')
  })

  it('M8: optimistic writing back the value it read, without the version, loses updates and oversells', { timeout: saleTimeoutMs }, async () => {
    const sale = await runSale(db, await instancesWith(db, [OptimisticGate, WritesBackWhatItRead]), 'optimistic', 400, 20)

    const verdict = await sale.check()
    expect(verdict.maxOversell).toBeGreaterThan(0)
    expect(verdict.violations.map((violation) => violation.invariant)).toContain('I1')
  })

  it('M7: no account lookup and no account index give one account two reservations, and the checker reports I3', async () => {
    const bare = await createTestDatabase()
    onTestFinished(() => bare.drop())
    await bare.pool.query('DROP INDEX reservations_one_per_account')
    const [app] = await instancesWith(bare, [UpdateGate, ForgetsTheAccount], 1)
    if (!app) throw new Error('no instance started')
    const dropId = await app.get(DropsRepository).create(aDrop({ stock: 5 }))
    const changeSlot = `mutant_${randomUUID().replaceAll('-', '')}`
    await createChangeSlot(bare.url, changeSlot)
    onTestFinished(() => dropChangeSlot(bare.url, changeSlot))
    const [buyer] = await insertBuyers(bare.pool, 1)
    if (!buyer) throw new Error('no buyer inserted')
    const authorization = `Bearer ${new SessionTokens(new SignedTokens(sessionKeys)).sign(buyer)}`

    for (const key of ['key-00000001', 'key-00000002']) {
      await app.inject({ method: 'POST', url: `/drops/${String(dropId)}/purchase`, headers: { authorization, 'idempotency-key': key } })
    }

    const verdict = await checkRun({ databaseUrl: bare.url, changeSlot, dropId })
    expect(verdict.violations).toContainEqual({ invariant: 'I3', message: `account ${buyer.accountId} has two reservations` })
  })

  it('M9: redis without the slot index lets a second buyer hold a slot Redis wrongly offers, and the checker reports I1', async () => {
    const bare = await createTestDatabase()
    onTestFinished(() => bare.drop())
    await bare.pool.query('DROP INDEX reservations_one_holder_per_slot')
    const [app] = await startInstances(bare, 4, { count: 1 })
    if (!app) throw new Error('no instance started')
    onTestFinished(() => app.close())
    const dropId = await app.get(DropsRepository).create(aDrop({ approach: 'redis', stock: 1 }))
    const changeSlot = `mutant_${randomUUID().replaceAll('-', '')}`
    await createChangeSlot(bare.url, changeSlot)
    onTestFinished(() => dropChangeSlot(bare.url, changeSlot))
    await insertReservation(bare.pool, { dropId, slot: 1 })
    await loadSlots(bare.pool, app.get(Redis), dropId, [1])

    const second = await purchase(app, dropId, await aBuyer(bare.pool))
    if (second.answer.outcome !== 'held') throw new Error(`the second buyer was answered ${second.answer.outcome}`)

    const verdict = await checkRun({ databaseUrl: bare.url, changeSlot, dropId, redis: await slotsAtTheEnd(app.get(Redis), dropId, null) })
    expect(verdict.violations).toContainEqual({
      invariant: 'I1',
      message: `slot 1 is held twice, the second time by reservation ${second.answer.reservation.id}`,
    })
  })

  it(
    'M10: a redis release without its SADD keeps the slot out of the set past two samples, which the sampler reports though the reconciler puts it back',
    { timeout: saleTimeoutMs },
    async () => {
      const instances = await startInstances(db, 4)
      onTestFinished(async () => {
        await Promise.all(instances.map((app) => app.close()))
      })
      const [first] = instances
      if (!first) throw new Error('no instance started')

      const { dropId, stock, verdict } = await sampledExpiry(db, instances, [Releases, ExpiresWithoutGivingBack])
      const late = verdict.violations.filter(
        ({ invariant, message }) => invariant === 'I2' && message.endsWith('was still out of the set two samples after its release'),
      )
      expect(late).toHaveLength(stock)
      expect(verdict.violations).toEqual(late)
      expect(await freeSlots(first.get(Redis), dropId)).toEqual(slotsUpTo(stock))
    },
  )

  it('M2: a sweeper that picks holds by deadline alone reaches for an order once its hold time has passed, and the constraint on orders refuses it', async () => {
    const { database, reservations } = reservationsWith(SweepsByDeadlineAlone)
    const dropId = await new DropsRepository(database).create(aDrop({ stock: 5 }))
    await insertOrderPastItsHold(database.pool, dropId)
    await insertHold(database.pool, dropId, (await aBuyer(database.pool)).accountId, -1000)

    await expect(reservations.expireDue(dropId, sweepBatch)).rejects.toMatchObject({ code: '23514', constraint: 'reservations_confirmed_before_expiry' })
  })

  it('M2: a sweeper that picks holds by deadline alone gives the unit of a hold it already expired back again on the next sweep, and the checker reports I2 and I4', async () => {
    const { database, reservations } = reservationsWith(SweepsByDeadlineAlone)
    const { dropId, stock, firstHold, verdict } = await sweepTwoHoldsInTurn(db, new DropsRepository(database), reservations)

    expect(await availableIn(db.pool, dropId)).toBe(stock + 1)
    expect(verdict.violations).toContainEqual({
      invariant: 'I2',
      message: `available ${String(stock + 1)} and taken 0 add up to ${String(stock + 1)}, not ${String(stock)}, at the end`,
    })
    expect(verdict.violations).toContainEqual({
      invariant: 'I4',
      message: `reservation ${firstHold} went from expired to expired and was written again after it had ended`,
    })
  })

  it('M6: a consumer that commits its requests as reserved before it writes their reservations, and dies in between, leaves the checker I2 and I4', async () => {
    const { dropId, queue, client, check } = await queueWith(MarksBeforeItReserves, 5)
    await insertRequests(db.pool, dropId, 3)

    await expect(queue.decideBatch(client, dropId)).rejects.toThrow(diedBetween)

    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'reserved', 'reserved'])
    expect(new Set((await check()).violations.map((violation) => violation.invariant))).toEqual(new Set(['I2', 'I4']))
  })

  it('M11: a consumer that ignores the line reserves a request that came after an earlier one was told sold out, and the checker reports I4', async () => {
    const { worker, dropId, queue, client, check } = await queueWith(IgnoresTheLine, 1)
    const [, , toldSoldOut] = await insertRequests(db.pool, dropId, 3)
    const decideThenLapse = async () => {
      await queue.decideBatch(client, dropId)
      await expireHolds(db.pool, worker.get(Releases), dropId)
    }
    await decideThenLapse()
    await decideThenLapse()
    const [later] = await insertRequests(db.pool, dropId, 1)
    if (!toldSoldOut || !later) throw new Error('inserting the requests returned none')

    await queue.decideBatch(client, dropId)

    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'reserved', 'sold_out', 'reserved'])
    expect((await check()).violations).toContainEqual(
      expect.objectContaining({
        invariant: 'I4',
        message: `request ${String(later.id)} was reserved after request ${String(toldSoldOut.id)}, which came before it, was told sold out`,
      }),
    )
  })

  it('M3: a confirm that ignores the status reaches a hold its buyer cancelled, and the constraint on released holds refuses it', async () => {
    const { database, reservations } = reservationsWith(ConfirmsAnyStatus)
    const dropId = await new DropsRepository(database).create(aDrop({ stock: 5 }))
    const reservationId = await insertReservation(database.pool, { dropId, status: 'cancelled', expiresIn: '1 minute' })

    await expect(reservations.confirmPaid(reservationId, await insertPendingPayment(database.pool, reservationId))).rejects.toMatchObject({
      code: '23514',
      constraint: 'reservations_released_when_ended',
    })
  })
})
