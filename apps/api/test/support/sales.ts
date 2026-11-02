import { randomUUID } from 'node:crypto'
import type { Type } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { checkRun, createChangeSlot, dropChangeSlot, type Told, type Verdict } from '@szechuan/invariants'
import { now, ProxyLayer, Recorder, toldFrom } from '@szechuan/loadgen'
import { Redis } from 'ioredis'
import type pg from 'pg'
import { onTestFinished } from 'vitest'
import type { Approach } from '../../src/drops/drop-status.ts'
import { DropsRepository } from '../../src/drops/drops.repository.ts'
import { SessionTokens } from '../../src/sessions/session-tokens.ts'
import { DropSlots } from '../../src/slots/drop-slots.ts'
import { startWorker } from './apps.ts'
import { aDrop, sessionKeys } from './builders.ts'
import type { TestDatabase } from './database.ts'
import { insertBuyers } from './fixtures.ts'
import { freeSlots, loadSlots, sampleSlots, slotDrop, slotsAtTheEnd, slotsUpTo } from './slots.ts'
import { until } from './until.ts'

export interface Sale {
  dropId: number
  told: Told
  check(): Promise<Verdict>
}

interface SaleOptions {
  holdSeconds?: number
  sampled?: boolean
}

export async function runSale(
  db: TestDatabase,
  instances: NestFastifyApplication[],
  approach: Approach,
  buyers: number,
  stock: number,
  { sampled = false, ...settings }: SaleOptions = {},
): Promise<Sale> {
  const [first] = instances
  if (!first) throw new Error('a sale needs an API instance')
  if (sampled && approach !== 'redis') throw new Error(`only a redis sale can be sampled, not ${approach}`)
  const dropId = await first.get(DropsRepository).create(aDrop({ approach, stock, ...settings }))
  const redis = first.get(Redis)
  if (approach === 'redis') {
    if (sampled) {
      const drop = await slotDrop(db.pool, dropId)
      await until(`the worker to load sampled drop ${String(dropId)}`, () => first.get(DropSlots).isLoaded(drop))
    } else {
      await loadSlots(db.pool, redis, dropId, slotsUpTo(stock))
    }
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
      if (verdict.sparseSampling) throw new Error(verdict.sparseSampling)
      return verdict
    },
  }
}

async function untilExpired(pool: pg.Pool, dropId: number, count: number): Promise<void> {
  await until(`${String(count)} expired holds in drop ${String(dropId)}`, async () => {
    const { rows } = await pool.query<{ expired: number }>("SELECT count(*)::int AS expired FROM reservations WHERE drop_id = $1 AND status = 'expired'", [
      dropId,
    ])
    return rows[0]?.expired === count
  })
}

export async function sampledExpiry(db: TestDatabase, instances: NestFastifyApplication[], swap?: [Type, Type]): Promise<{ dropId: number; verdict: Verdict }> {
  const worker = await startWorker(db, { sweepTickMs: 200, reconcileTickMs: 1000, ...(swap && { swap }) })
  onTestFinished(() => worker.close())
  const sale = await runSale(db, instances, 'redis', 40, 20, { holdSeconds: 3, sampled: true })
  await untilExpired(db.pool, sale.dropId, 20)
  await until('every expired slot back in the set', async () => (await freeSlots(worker.get(Redis), sale.dropId)).length === 20)
  return { dropId: sale.dropId, verdict: await sale.check() }
}
