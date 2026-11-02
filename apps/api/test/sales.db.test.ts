import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import type { Approach } from '../src/drops/drop-status.ts'
import { startInstances, startWorker } from './support/apps.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { runSale, untilExpired } from './support/sales.ts'
import { freeSlots } from './support/slots.ts'
import { until } from './support/until.ts'

let db: TestDatabase
let instances: NestFastifyApplication[]

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  instances = await startInstances(db, 20)
  return async () => {
    await Promise.all(instances.map((app) => app.close()))
  }
})

const invariantsOf = (violations: { invariant: string }[]) => new Set(violations.map((violation) => violation.invariant))

describe('a drop of 100 units for 2,000 buyers pressing at once, across two API instances', () => {
  it.each<Approach>(['update', 'for_update', 'optimistic', 'redis'])(
    'sells exactly the stock under %s, and the checker finds the run clean',
    async (approach) => {
      const sale = await runSale(db, instances, approach, 2000, 100)

      const verdict = await sale.check()
      const holds = await db.pool.query('SELECT count(*)::int AS count FROM reservations WHERE drop_id = $1', [sale.dropId])
      expect(verdict).toMatchObject({ violations: [], maxOversell: 0, unsold: 0, stuck: 0 })
      expect(holds.rows).toEqual([{ count: 100 }])
    },
    60_000,
  )

  it('oversells under naive, and the checker reports it from the change stream while one item per buyer and every answer still hold', async () => {
    const sale = await runSale(db, instances, 'naive', 2000, 100)

    const verdict = await sale.check()
    expect(verdict.maxOversell).toBeGreaterThan(0)
    expect(invariantsOf(verdict.violations)).toEqual(new Set(['I1', 'I2']))
    expect(verdict.violations.filter((violation) => violation.invariant === 'I1').length).toBeGreaterThanOrEqual(verdict.maxOversell)
  }, 60_000)
})

describe('slots going back under redis, as a sampler of Redis sees them', () => {
  it('has the slot of every expired hold back in the set within two samples of its release', async () => {
    const worker = await startWorker(db, { sweepTickMs: 200, reconcileTickMs: 1000 })
    onTestFinished(() => worker.close())
    const sale = await runSale(db, instances, 'redis', 40, 20, { holdSeconds: 3, sampled: true })
    await untilExpired(db.pool, sale.dropId, 20)
    await until('every expired slot back in the set', async () => (await freeSlots(worker.get(Redis), sale.dropId)).length === 20)

    expect((await sale.check()).violations).toEqual([])
  }, 60_000)
})
