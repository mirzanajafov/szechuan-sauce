import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { DynamicModule, Type } from '@nestjs/common'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { checkRun, createChangeSlot, dropChangeSlot, sparseSlotSamples, type Told, type Verdict } from '@szechuan/invariants'
import { now, ProxyLayer, Recorder, toldFrom } from '@szechuan/loadgen'
import { Redis } from 'ioredis'
import type pg from 'pg'
import { onTestFinished } from 'vitest'
import { AppModule } from '../../src/app.module.ts'
import { createApp } from '../../src/bootstrap.ts'
import type { WorkerConfig } from '../../src/config.ts'
import type { Approach } from '../../src/drops/drop-status.ts'
import { DropsRepository } from '../../src/drops/drops.repository.ts'
import { SessionTokens } from '../../src/sessions/session-tokens.ts'
import { DropSlots } from '../../src/slots/drop-slots.ts'
import { WorkerModule } from '../../src/worker.module.ts'
import { aDrop, apiConfig, sessionKeys, workerConfig } from './builders.ts'
import type { TestDatabase } from './database.ts'
import { insertBuyers } from './fixtures.ts'
import { loadSlots, sampleSlots, slotDrop, slotsAtTheEnd, slotsUpTo, untilLoaded } from './slots.ts'

export interface Sale {
  dropId: number
  told: Told
  check(): Promise<Verdict>
}

export interface Instances {
  count?: number
  swap?: [Type, Type]
}

async function built(root: DynamicModule, swap?: [Type, Type]): Promise<NestFastifyApplication> {
  if (!swap) return createApp(root)
  const module = await Test.createTestingModule({ imports: [root] })
    .overrideProvider(swap[0])
    .useClass(swap[1])
    .compile()
  return module.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { abortOnError: false })
}

export async function startInstances(db: TestDatabase, poolSize: number, { count = 2, swap }: Instances = {}): Promise<NestFastifyApplication[]> {
  return Promise.all(
    Array.from({ length: count }, async () => {
      const app = await built(AppModule.register(apiConfig(db.url, poolSize)), swap)
      await app.listen(0, '127.0.0.1')
      return app
    }),
  )
}

export async function startWorker(db: TestDatabase, settings: Partial<WorkerConfig> = {}, swap?: [Type, Type]): Promise<NestFastifyApplication> {
  const worker = await built(WorkerModule.register({ ...workerConfig(db.url), ...settings }), swap)
  await worker.init()
  return worker
}

export interface SaleOptions {
  holdSeconds?: number
  sampled?: boolean
  loadedByWorker?: boolean
}

export async function runSale(
  db: TestDatabase,
  instances: NestFastifyApplication[],
  approach: Approach,
  buyers: number,
  stock: number,
  { sampled = false, loadedByWorker = false, ...settings }: SaleOptions = {},
): Promise<Sale> {
  const [first] = instances
  if (!first) throw new Error('a sale needs an API instance')
  const dropId = await first.get(DropsRepository).create(aDrop({ approach, stock, ...settings }))
  const redis = first.get(Redis)
  if (approach === 'redis') {
    if (loadedByWorker) await untilLoaded(first.get(DropSlots), await slotDrop(db.pool, dropId))
    else await loadSlots(db.pool, redis, dropId, slotsUpTo(stock))
  }
  const sampler = sampled ? sampleSlots(redis, dropId) : undefined
  const changeSlot = `sale_${randomUUID().replaceAll('-', '')}`
  await createChangeSlot(db.url, changeSlot)
  onTestFinished(() => dropChangeSlot(db.url, changeSlot))

  const sessions = await insertBuyers(db.pool, buyers)
  const tokens = new SessionTokens(sessionKeys)
  const proxy = new ProxyLayer(await Promise.all(instances.map((app) => app.getUrl())), 256)
  const recorder = new Recorder(proxy)
  await Promise.all(
    sessions.map((session, buyer) => {
      const key = `buyer-${String(buyer)}-key-1`
      const headers = { authorization: `Bearer ${tokens.sign(session)}`, 'idempotency-key': key }
      return recorder.send(buyer, 'purchase', key, { method: 'POST', path: `/drops/${String(dropId)}/purchase`, headers }, now())
    }),
  )
  await proxy.close()

  const told = toldFrom(recorder.records, (buyer) => {
    const session = sessions[buyer]
    if (!session) throw new Error(`buyer ${String(buyer)} has no session`)
    return session.accountId
  })
  return {
    dropId,
    told,
    check: async () => {
      const verdict = await checkRun({
        databaseUrl: db.url,
        changeSlot,
        dropId,
        told,
        ...(approach === 'redis' && { redis: await slotsAtTheEnd(redis, dropId, (await sampler?.stop()) ?? null) }),
      })
      const sparse = sparseSlotSamples(verdict.longestSlotSampleGapMs)
      if (sparse) throw new Error(sparse)
      return verdict
    },
  }
}

export async function untilExpired(pool: pg.Pool, dropId: number, count: number): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    const { rows } = await pool.query<{ expired: number }>("SELECT count(*)::int AS expired FROM reservations WHERE drop_id = $1 AND status = 'expired'", [
      dropId,
    ])
    if (rows[0]?.expired === count) return
    await delay(50)
  }
  throw new Error(`drop ${String(dropId)} never had ${String(count)} expired holds`)
}
