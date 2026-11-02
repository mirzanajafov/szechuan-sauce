import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { checkRun, createChangeSlot, dropChangeSlot, type Verdict } from '@szechuan/invariants'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { Database } from '../src/database/database.ts'
import type { Approach } from '../src/drops/drop-status.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { Releases } from '../src/reservations/releases.ts'
import { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { lanesOutOfStep, outcomesOf, type Race, raceConfirmAgainstCancel, raceConfirmAgainstExpiry, slotsOutOfStep } from './support/races.ts'
import { slotsAtTheEnd } from './support/slots.ts'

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

async function aRace(approach: Approach): Promise<Race & { checkFirstLane(): Promise<Verdict> }> {
  const rounds = 400
  const lanes = await Promise.all(Array.from({ length: 25 }, () => app.get(DropsRepository).create(aDrop({ approach, stock: rounds }))))
  const [first] = lanes
  if (first === undefined) throw new Error('a race needs a lane')
  const changeSlot = `race_${randomUUID().replaceAll('-', '')}`
  await createChangeSlot(db.url, changeSlot)
  onTestFinished(() => dropChangeSlot(db.url, changeSlot))
  const redis = app.get(Redis)
  return {
    pool: app.get(Database).pool,
    reservations: app.get(ReservationsRepository),
    releases: app.get(Releases),
    lanes,
    rounds,
    checkFirstLane: async () =>
      checkRun({
        databaseUrl: db.url,
        changeSlot,
        dropId: first,
        ...(approach === 'redis' && { redis: await slotsAtTheEnd(redis, first, null) }),
      }),
  }
}

describe.each<Approach>(['update', 'redis'])('10,000 holds under %s raced to their end, in 25 lanes of 400', (approach) => {
  const unitsOutOfStep = (race: Race) => (approach === 'redis' ? slotsOutOfStep(race, app.get(Redis)) : lanesOutOfStep(race))

  it('lets exactly one of a confirm and the sweeper win at the deadline, gives the unit back exactly when there is no order, and pays only for orders', async () => {
    const race = await aRace(approach)

    await raceConfirmAgainstExpiry(race)

    const outcomes = await outcomesOf(race)
    expect(Object.keys(outcomes).sort()).toEqual(['confirmed succeeded', 'expired refunded'])
    expect((outcomes['confirmed succeeded'] ?? 0) + (outcomes['expired refunded'] ?? 0)).toBe(10_000)
    expect(await unitsOutOfStep(race)).toEqual([])
    expect((await race.checkFirstLane()).violations).toEqual([])
  }, 180_000)

  it('lets exactly one of a confirm and a cancel win, without depending on the clock', async () => {
    const race = await aRace(approach)

    await raceConfirmAgainstCancel(race)

    const outcomes = await outcomesOf(race)
    expect(Object.keys(outcomes).sort()).toEqual(['cancelled refunded', 'confirmed succeeded'])
    expect((outcomes['confirmed succeeded'] ?? 0) + (outcomes['cancelled refunded'] ?? 0)).toBe(10_000)
    expect(await unitsOutOfStep(race)).toEqual([])
    expect((await race.checkFirstLane()).violations).toEqual([])
  }, 180_000)
})
