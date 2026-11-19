import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { demoKeys, verdictOf } from '@szechuan/contracts'
import { closeCrowd, type Crowd, type DemoDrop, openCrowd, runDrop, seedBuyers, unsettledDemoDrop } from '@szechuan/crowd'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import type { Approach } from '../src/drops/drop-status.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { startInstances, startWorker } from './support/apps.ts'
import { aDrop, sessionKeys, testRedisUrl } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'

const buyers = 2000
const stock = 100
const dropTimeoutMs = 90_000

let db: TestDatabase
let instances: NestFastifyApplication[]
let crowd: Crowd

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  instances = await startInstances(db, 20)
  const worker = await startWorker(db, { dropTickMs: 100, sweepTickMs: 100 })
  return async () => {
    await Promise.all([...instances.map((app) => app.close()), worker.close()])
  }
})

beforeAll(async () => {
  const [signing] = sessionKeys
  crowd = openCrowd({
    apiUrls: await Promise.all(instances.map((app) => app.getUrl())),
    databaseUrl: db.url,
    redisUrl: testRedisUrl,
    sessionKey: `${signing.id}:${signing.secret.toString('base64')}`,
    buyers,
    windowMs: 1,
    earlyShare: 0.5,
  })
  await seedBuyers(crowd.pool, buyers)
  return () => closeCrowd(crowd)
})

function repository(): DropsRepository {
  const [first] = instances
  if (!first) throw new Error('the crowd needs an API instance')
  return first.get(DropsRepository)
}

async function aDropFor(approach: Approach, startsInMs: number, demo = true): Promise<number> {
  const startsAt = Date.now() + startsInMs
  const id = await repository().create(
    aDrop({ approach, stock, opensAt: new Date(startsAt - 3000), startsAt: new Date(startsAt), endsAt: new Date(startsAt + 15_000), holdSeconds: 3 }),
  )
  if (demo) await db.pool.query('UPDATE drops SET demo = true WHERE id = $1', [id])
  onTestFinished(async () => {
    await crowd.redis.unlink(...Object.values(demoKeys(id)))
  })
  return id
}

async function aDemoDrop(approach: Approach, startsInMs = 3000): Promise<DemoDrop> {
  const id = await aDropFor(approach, startsInMs)
  const drop = await unsettledDemoDrop(crowd.pool)
  if (drop?.id !== id) throw new Error(`the crowd read demo drop ${String(drop?.id)} instead of ${String(id)}`)
  return drop
}

async function storedVerdict(dropId: number) {
  return verdictOf(JSON.parse((await crowd.redis.get(demoKeys(dropId).verdict)) ?? 'null'))
}

describe('the crowd on a demo drop, against the API and the worker', () => {
  it('buys into the drop, waits for it to settle, and writes a clean verdict that covers what its buyers were told', { timeout: dropTimeoutMs }, async () => {
    const drop = await aDemoDrop('update')

    const report = await runDrop(crowd, drop)

    expect(report).toMatchObject({ buyers, verdict: { state: 'checked', told: true, violations: [] } })
    expect(report.holds).toBeGreaterThanOrEqual(stock)
    expect(await storedVerdict(drop.id)).toEqual(report.verdict)
    expect(await crowd.redis.ttl(demoKeys(drop.id).verdict)).toBeGreaterThan(86_390)
  })

  it("finds naive's broken counter, and its oversell when that outlives the holds, the planted bug once more", { timeout: dropTimeoutMs }, async () => {
    const drop = await aDemoDrop('naive')

    const { verdict } = await runDrop(crowd, drop)

    const invariants = verdict.state === 'checked' ? [...new Set(verdict.violations.map((violation) => violation.invariant))] : []
    expect(verdict).toMatchObject({ state: 'checked', told: true })
    expect(invariants).toContain('I2')
    expect(invariants.filter((invariant) => invariant !== 'I1' && invariant !== 'I2')).toEqual([])
  })

  it('sends nothing to a drop it first sees after the start, and still checks its end state', { timeout: dropTimeoutMs }, async () => {
    const drop = await aDemoDrop('update', -1000)

    const report = await runDrop(crowd, drop)

    expect(report).toMatchObject({ buyers: 0, holds: 0, verdict: { state: 'checked', told: false, violations: [] } })
  })

  it('never reads a drop that is not a demo drop', async () => {
    await aDropFor('update', 3000, false)

    expect(await unsettledDemoDrop(crowd.pool)).toBeUndefined()
  })
})
