import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { checkRun, createChangeSlot, dropChangeSlot, type Verdict } from '@szechuan/invariants'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { Database } from '../src/database/database.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { lanesOutOfStep, outcomesOf, type Race, raceConfirmAgainstCancel, raceConfirmAgainstExpiry } from './support/races.ts'

let db: TestDatabase
let app: NestFastifyApplication

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  app = await createApp(AppModule.register(apiConfig(db.url, 60)))
  await app.init()
  return () => app.close()
})

async function aRace(): Promise<Race & { checkFirstLane(): Promise<Verdict> }> {
  const rounds = 400
  const lanes = await Promise.all(Array.from({ length: 25 }, () => app.get(DropsRepository).create(aDrop({ stock: rounds }))))
  const [first] = lanes
  if (first === undefined) throw new Error('a race needs a lane')
  const changeSlot = `race_${randomUUID().replaceAll('-', '')}`
  await createChangeSlot(db.url, changeSlot)
  onTestFinished(() => dropChangeSlot(db.url, changeSlot))
  return {
    pool: app.get(Database).pool,
    reservations: app.get(ReservationsRepository),
    lanes,
    rounds,
    checkFirstLane: () => checkRun({ databaseUrl: db.url, changeSlot, dropId: first }),
  }
}

describe('10,000 holds raced to their end, in 25 lanes of 400', () => {
  it('lets exactly one of a confirm and the sweeper win at the deadline, gives the unit back exactly when there is no order, and pays only for orders', async () => {
    const race = await aRace()

    await raceConfirmAgainstExpiry(race)

    const outcomes = await outcomesOf(race)
    expect(Object.keys(outcomes).sort()).toEqual(['confirmed succeeded', 'expired refunded'])
    expect((outcomes['confirmed succeeded'] ?? 0) + (outcomes['expired refunded'] ?? 0)).toBe(10_000)
    expect(await lanesOutOfStep(race)).toEqual([])
    expect((await race.checkFirstLane()).violations).toEqual([])
  }, 180_000)

  it('lets exactly one of a confirm and a cancel win, without depending on the clock', async () => {
    const race = await aRace()

    await raceConfirmAgainstCancel(race)

    const outcomes = await outcomesOf(race)
    expect(Object.keys(outcomes).sort()).toEqual(['cancelled refunded', 'confirmed succeeded'])
    expect((outcomes['confirmed succeeded'] ?? 0) + (outcomes['cancelled refunded'] ?? 0)).toBe(10_000)
    expect(await lanesOutOfStep(race)).toEqual([])
    expect((await race.checkFirstLane()).violations).toEqual([])
  }, 180_000)
})
