import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import type { Approach } from '../src/drops/drop-status.ts'
import { startInstances, startWorker } from './support/apps.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { runSale, saleTimeoutMs, sampledExpiry } from './support/sales.ts'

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
    { timeout: saleTimeoutMs },
    async (approach) => {
      const sale = await runSale(db, instances, approach, 2000, 100)

      const verdict = await sale.check()
      const holds = await db.pool.query('SELECT count(*)::int AS count FROM reservations WHERE drop_id = $1', [sale.dropId])
      const { held = 0, replay = 0, sold_out: soldOut = 0, ...others } = sale.endings
      expect.soft(verdict).toMatchObject({ violations: [], maxOversell: 0, unsold: 0, stuck: 0 })
      expect.soft(holds.rows).toEqual([{ count: 100 }])
      expect.soft(others, 'how the buyers who were neither held nor sold out ended').toEqual({})
      expect.soft({ told: held + replay, soldOut }).toEqual({ told: 100, soldOut: 1900 })
    },
  )

  it('sells exactly the stock under queue, and tells everyone else sold out by the end, through the wait or a poll', { timeout: saleTimeoutMs }, async () => {
    const worker = await startWorker(db, { queueTickMs: 10 })
    onTestFinished(() => worker.close())
    const sale = await runSale(db, instances, 'queue', 2000, 100, { endsAt: new Date(Date.now() + 25_000) })

    const verdict = await sale.check()
    const holds = await db.pool.query('SELECT count(*)::int AS count FROM reservations WHERE drop_id = $1', [sale.dropId])
    const { held = 0, sold_out: soldOut = 0, ...others } = sale.endings
    expect.soft(verdict).toMatchObject({ violations: [], maxOversell: 0, unsold: 0, stuck: 0 })
    expect.soft(holds.rows).toEqual([{ count: 100 }])
    expect.soft(others, 'how the buyers who were neither held nor sold out ended').toEqual({})
    expect.soft({ held, soldOut }).toEqual({ held: 100, soldOut: 1900 })
  })

  it(
    'oversells under naive, and the checker reports it from the change stream while one item per buyer and every answer still hold',
    { timeout: saleTimeoutMs },
    async () => {
      const sale = await runSale(db, instances, 'naive', 2000, 100)

      const verdict = await sale.check()
      expect(verdict.maxOversell).toBeGreaterThan(0)
      expect(invariantsOf(verdict.violations)).toEqual(new Set(['I1', 'I2']))
      expect(verdict.violations.filter((violation) => violation.invariant === 'I1').length).toBeGreaterThanOrEqual(verdict.maxOversell)
    },
  )
})

describe('slots going back under redis, as a sampler of Redis sees them', () => {
  it('has the slot of every expired hold back in the set within two samples of its release', { timeout: saleTimeoutMs }, async () => {
    expect((await sampledExpiry(db, instances)).verdict.violations).toEqual([])
  })
})
