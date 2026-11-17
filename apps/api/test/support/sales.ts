import { randomUUID } from 'node:crypto'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { PurchaseAnswer } from '@szechuan/contracts'
import { checkRun, createChangeSlot, dropChangeSlot, type Told, type Verdict } from '@szechuan/invariants'
import {
  type Delivery,
  type Exchange,
  longestAnswerWaitMs,
  maxRetries,
  now,
  ProxyLayer,
  purchaseAnswer,
  Recorder,
  type RequestRecord,
  requestTimeoutMs,
  retryable,
  retryAt,
  seededRandom,
  sleepUntil,
  toldFrom,
} from '@szechuan/loadgen'
import { Redis } from 'ioredis'
import { onTestFinished } from 'vitest'
import type { Approach } from '../../src/drops/drop-status.ts'
import { DropsRepository } from '../../src/drops/drops.repository.ts'
import { SessionTokens } from '../../src/sessions/session-tokens.ts'
import { SignedTokens } from '../../src/tokens/signed-tokens.ts'
import { DropSlots } from '../../src/slots/drop-slots.ts'
import { startWorker, type Swap } from './apps.ts'
import { aDrop, sessionKeys } from './builders.ts'
import type { TestDatabase } from './database.ts'
import { insertBuyers, statusCounts } from './fixtures.ts'
import { freeSlots, loadSlots, sampleSlots, slotDrop, slotsAtTheEnd, slotsUpTo } from './slots.ts'
import { until } from './until.ts'

type Ending = PurchaseAnswer['outcome'] | 'unreadable' | Exclude<Delivery['kind'], 'answered'>

export interface Sale {
  dropId: number
  told: Told
  endings: Partial<Record<Ending, number>>
  check(): Promise<Verdict>
}

const retryWindowMs = 30_000

export const saleTimeoutMs = retryWindowMs + requestTimeoutMs + longestAnswerWaitMs + 15_000

function endingOf(record: RequestRecord): Ending {
  if (record.delivery !== 'answered') return record.delivery
  return purchaseAnswer(record.answer)?.outcome ?? 'unreadable'
}

function endingsOf(records: readonly RequestRecord[]): Partial<Record<Ending, number>> {
  const last = new Map(records.map((record) => [record.buyer, endingOf(record)]))
  const endings: Partial<Record<Ending, number>> = {}
  for (const ending of last.values()) endings[ending] = (endings[ending] ?? 0) + 1
  return endings
}

interface SaleOptions {
  holdSeconds?: number
  endsAt?: Date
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
  const tokens = new SessionTokens(new SignedTokens(sessionKeys))
  const proxy = new ProxyLayer(await Promise.all(instances.map((app) => app.getUrl())), 256)
  const recorder = new Recorder(proxy)
  const retryLimit = sampled ? 0 : maxRetries
  const lastTryAt = now() + retryWindowMs
  await Promise.all(
    sessions.map(async (session, buyer) => {
      const key = `buyer-${String(buyer)}-key-1`
      const authorization = `Bearer ${tokens.sign(session)}`
      const request: Exchange = { method: 'POST', path: `/drops/${String(dropId)}/purchase`, headers: { authorization, 'idempotency-key': key } }
      const random = seededRandom(buyer)
      let at = now()
      let failures = 0
      for (;;) {
        let answer = purchaseAnswer((await recorder.send(buyer, 'purchase', key, request, at)).answer)
        while (answer?.outcome === 'queued' && now() < lastTryAt) {
          const poll: Exchange = { method: 'GET', path: `/purchase-requests/${answer.requestId}`, headers: { authorization } }
          answer = purchaseAnswer((await recorder.send(buyer, 'poll', null, poll, now())).answer)
        }
        if (!retryable(answer)) return
        failures += 1
        if (failures > retryLimit) return
        at = retryAt(random, failures, answer?.retryAfterMs)
        if (at > lastTryAt) return
        await sleepUntil(at)
      }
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
    endings: endingsOf(recorder.records),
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

export async function sampledExpiry(
  db: TestDatabase,
  instances: NestFastifyApplication[],
  swap?: Swap,
): Promise<{ dropId: number; stock: number; verdict: Verdict }> {
  const stock = 20
  const worker = await startWorker(db, { sweepTickMs: 200, reconcileTickMs: 1000, ...(swap && { swap }) })
  onTestFinished(() => worker.close())
  const sale = await runSale(db, instances, 'redis', 2 * stock, stock, { holdSeconds: 3, sampled: true })
  await until('every hold to expire', async () => (await statusCounts(db.pool, sale.dropId)).expired === stock)
  await until('every expired slot back in the set', async () => (await freeSlots(worker.get(Redis), sale.dropId)).length === stock)
  return { dropId: sale.dropId, stock, verdict: await sale.check() }
}
