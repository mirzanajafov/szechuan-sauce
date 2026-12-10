import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { crowdOf, crowdVerdictOf, demoKeys } from '@szechuan/contracts'
import { closeCrowd, type Crowd, type DemoDrop, openCrowd, runDrop, seedBuyers, unsettledDemoDrop } from '@szechuan/crowd'
import { connectionsPerInstance, ProxyLayer } from '@szechuan/loadgen'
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
let limited: NestFastifyApplication[]
let crowd: Crowd

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  instances = await startInstances(db, 20)
  limited = await startInstances(db, 20, { count: 1, config: { limits: true, trustedProxies: ['127.0.0.1/32'] } })
  const worker = await startWorker(db, { dropTickMs: 100, sweepTickMs: 100, roomTickMs: 100 })
  return async () => {
    await Promise.all([...instances.map((app) => app.close()), ...limited.map((app) => app.close()), worker.close()])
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

interface DropShape {
  startsInMs?: number
  room?: boolean
  demo?: boolean
}

async function aDropFor(approach: Approach, { startsInMs = 3000, room = false, demo = true }: DropShape = {}): Promise<number> {
  const startsAt = Date.now() + startsInMs
  const id = await repository().create(
    aDrop({
      approach,
      stock,
      room,
      admissionRate: room ? 500 : null,
      opensAt: new Date(startsAt - 3000),
      startsAt: new Date(startsAt),
      endsAt: new Date(startsAt + 15_000),
      holdSeconds: 3,
    }),
  )
  if (demo) await db.pool.query('UPDATE drops SET demo = true WHERE id = $1', [id])
  onTestFinished(async () => {
    await crowd.redis.unlink(...Object.values(demoKeys(id)))
  })
  return id
}

async function aDemoDrop(approach: Approach, shape: DropShape = {}): Promise<DemoDrop> {
  const id = await aDropFor(approach, shape)
  const drop = await unsettledDemoDrop(crowd.pool)
  if (drop?.id !== id) throw new Error(`the crowd read demo drop ${String(drop?.id)} instead of ${String(id)}`)
  return drop
}

async function proxyTo(apps: NestFastifyApplication[]): Promise<ProxyLayer> {
  return new ProxyLayer(await Promise.all(apps.map((app) => app.getUrl())), connectionsPerInstance)
}

async function storedVerdict(dropId: number) {
  return crowdVerdictOf(JSON.parse((await crowd.redis.get(demoKeys(dropId).verdict)) ?? 'null'))
}

describe('the crowd on a demo drop, against the API and the worker', () => {
  it('buys into the drop, waits for it to settle, and writes a clean verdict that covers what its buyers were told', { timeout: dropTimeoutMs }, async () => {
    const drop = await aDemoDrop('update')

    const report = await runDrop(crowd, drop, await proxyTo(instances))

    expect(report).toMatchObject({ buyers, verdict: { state: 'checked', told: 'checked', violations: [] } })
    expect(report.holds).toBeGreaterThanOrEqual(stock)
    expect(await storedVerdict(drop.id)).toEqual(report.verdict)
    expect(await crowd.redis.ttl(demoKeys(drop.id).verdict)).toBeGreaterThan(86_390)
    const numbers = crowdOf(JSON.parse((await crowd.redis.get(demoKeys(drop.id).crowd)) ?? 'null'))
    expect(numbers?.buyers).toBe(buyers)
    expect(numbers?.winners).toBeGreaterThanOrEqual(stock)
    expect(numbers?.winners).toBeLessThanOrEqual(report.holds)
    expect(numbers?.holdP99Ms).toBeGreaterThan(0)
    expect(await crowd.redis.ttl(demoKeys(drop.id).crowd)).toBeGreaterThan(86_390)
  })

  it("finds naive's broken counter, and its oversell when that outlives the holds, the planted bug once more", { timeout: dropTimeoutMs }, async () => {
    const drop = await aDemoDrop('naive')

    const { verdict } = await runDrop(crowd, drop, await proxyTo(instances))

    const invariants = verdict.state === 'checked' ? [...new Set(verdict.violations.map((violation) => violation.invariant))] : []
    expect(verdict).toMatchObject({ state: 'checked', told: 'checked' })
    expect(invariants).toContain('I2')
    expect(invariants.filter((invariant) => invariant !== 'I1' && invariant !== 'I2')).toEqual([])
  })

  it('sends nothing to a drop it first sees after the start, and says the check covered the end state only', { timeout: dropTimeoutMs }, async () => {
    const drop = await aDemoDrop('update', { startsInMs: -1000 })

    const report = await runDrop(crowd, drop, await proxyTo(instances))

    expect(report).toMatchObject({ buyers: 0, holds: 0, verdict: { state: 'checked', told: 'none sent', violations: [] } })
  })

  it(
    "says it doesn't know what its buyers were told when it restarted after sending them, and clears the numbers it left",
    { timeout: dropTimeoutMs },
    async () => {
      const drop = await aDemoDrop('update', { startsInMs: -1000 })
      await crowd.redis.set(demoKeys(drop.id).sent, String(buyers))
      await crowd.redis.set(demoKeys(drop.id).crowd, JSON.stringify({ buyers: 700, winners: 90, holdP99Ms: 41, earlierLoserShare: 0.2 }))

      const report = await runDrop(crowd, drop, await proxyTo(instances))

      expect(report).toMatchObject({ buyers: 0, verdict: { state: 'checked', told: 'unknown', violations: [] } })
      expect(await crowd.redis.exists(demoKeys(drop.id).crowd)).toBe(0)
    },
  )

  it('never reads a drop that is not a demo drop', async () => {
    await aDropFor('update', { demo: false })

    expect(await unsettledDemoDrop(crowd.pool)).toBeUndefined()
  })
})

describe('the crowd on room drops, against an API with its limits on', () => {
  it(
    'goes through the room with its own challenges on two drops in a row, the same accounts joining both, with no request rate limited',
    { timeout: 2 * dropTimeoutMs },
    async () => {
      const first = await aDemoDrop('update', { room: true })
      const firstReport = await runDrop(crowd, first, await proxyTo(limited))
      const second = await aDemoDrop('update', { room: true })
      const secondReport = await runDrop(crowd, second, await proxyTo(limited))

      for (const report of [firstReport, secondReport]) {
        expect(report).toMatchObject({ buyers, limited: 0, verdict: { state: 'checked', told: 'checked', violations: [] } })
        expect(report.holds).toBeGreaterThanOrEqual(stock)
      }
    },
  )
})
