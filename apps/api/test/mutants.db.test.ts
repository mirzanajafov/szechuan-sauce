import { randomUUID } from 'node:crypto'
import { Logger, type Type } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { checkRun, createChangeSlot, dropChangeSlot } from '@szechuan/invariants'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Database } from '../src/database/database.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { OptimisticGate } from '../src/purchases/optimistic.gate.ts'
import { UpdateGate } from '../src/purchases/update.gate.ts'
import { Releases } from '../src/reservations/releases.ts'
import type { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import { SessionTokens } from '../src/sessions/session-tokens.ts'
import { DropSlots } from '../src/slots/drop-slots.ts'
import { ForgetsTheAccount, InsertsWithoutStock, WritesBackWhatItRead } from './mutants/gates.ts'
import { ConfirmsAnyStatus, SweepsByDeadlineAlone } from './mutants/reservations.ts'
import { aDrop, sessionKeys, testRedisUrl } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertBuyers } from './support/fixtures.ts'
import { raceConfirmAgainstCancel, raceConfirmAgainstExpiry } from './support/races.ts'
import { runSale, startInstances } from './support/sales.ts'

let db: TestDatabase

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

async function instancesWith(database: TestDatabase, swap: [Type, Type], count = 2): Promise<NestFastifyApplication[]> {
  const instances = await startInstances(database, 20, { count, swap })
  onTestFinished(async () => {
    await Promise.all(instances.map((app) => app.close()))
  })
  return instances
}

async function raceWith(reservations: (database: Database) => ReservationsRepository) {
  const database = new Database({ url: db.url, poolSize: 20, statementTimeoutMs: 2000 })
  const redis = new Redis(testRedisUrl, { lazyConnect: true })
  onTestFinished(async () => {
    redis.disconnect()
    await database.onApplicationShutdown()
  })
  const drops = new DropsRepository(database)
  const lanes = await Promise.all(Array.from({ length: 5 }, () => drops.create(aDrop({ stock: 20 }))))
  const repository = reservations(database)
  return { pool: database.pool, reservations: repository, releases: new Releases(repository, new DropSlots(redis)), lanes, rounds: 20 }
}

describe('mutants, each a safety mechanism broken on purpose, that a run has to catch', () => {
  it('M1: a conditional update that inserts even when it took no unit oversells, and the checker reports I1', async () => {
    const sale = await runSale(db, await instancesWith(db, [UpdateGate, InsertsWithoutStock]), 'update', 400, 20)

    const verdict = await sale.check()
    expect(verdict.maxOversell).toBeGreaterThan(0)
    expect(verdict.violations.map((violation) => violation.invariant)).toContain('I1')
  }, 60_000)

  it('M8: optimistic writing back the value it read, without the version, loses updates and oversells', async () => {
    const sale = await runSale(db, await instancesWith(db, [OptimisticGate, WritesBackWhatItRead]), 'optimistic', 400, 20)

    const verdict = await sale.check()
    expect(verdict.maxOversell).toBeGreaterThan(0)
    expect(verdict.violations.map((violation) => violation.invariant)).toContain('I1')
  }, 60_000)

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
    const authorization = `Bearer ${new SessionTokens(sessionKeys).sign(buyer)}`

    for (const key of ['key-00000001', 'key-00000002']) {
      await app.inject({ method: 'POST', url: `/drops/${String(dropId)}/purchase`, headers: { authorization, 'idempotency-key': key } })
    }

    const verdict = await checkRun({ databaseUrl: bare.url, changeSlot, dropId })
    expect(verdict.violations).toContainEqual({ invariant: 'I3', message: `account ${buyer.accountId} has two reservations` })
  })

  it('M2: a sweeper that picks holds by deadline alone reaches for orders too, and the constraint on orders fails the expiry race', async () => {
    const race = await raceWith((database) => new SweepsByDeadlineAlone(database))

    await expect(raceConfirmAgainstExpiry(race)).rejects.toMatchObject({ code: '23514', constraint: 'reservations_confirmed_before_expiry' })
  }, 60_000)

  it('M3: a confirm that ignores the status confirms cancelled holds, and the constraint on released holds fails the cancel race', async () => {
    const race = await raceWith((database) => new ConfirmsAnyStatus(database))

    await expect(raceConfirmAgainstCancel(race)).rejects.toMatchObject({ code: '23514', constraint: 'reservations_released_when_ended' })
  }, 60_000)
})
