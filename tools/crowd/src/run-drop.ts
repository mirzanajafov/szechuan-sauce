import { type DemoVerdict, demoKeptForSeconds, demoKeys } from '@szechuan/contracts'
import { checkSettled, type Told } from '@szechuan/invariants'
import { actAsHuman, connectionsPerInstance, ProxyLayer, Recorder, toldFrom } from '@szechuan/loadgen'
import { Redis } from 'ioredis'
import pg from 'pg'
import { challengeMinter, crowdBuyer, sessionSigner } from './buyers.ts'
import type { CrowdConfig } from './config.ts'
import { humansOf, type Signers } from './crowd.ts'
import { type DemoDrop, settledBy } from './drops.ts'
import { checkBudgetMs, freeSlotsOf, verdictWithin } from './verdict.ts'

export interface Crowd {
  config: CrowdConfig
  pool: pg.Pool
  redis: Redis
  proxy: ProxyLayer
  signers: Signers
}

export interface DropReport {
  dropId: number
  buyers: number
  holds: number
  orders: number
  checkMs: number
  verdict: DemoVerdict
}

const settleWaitMs = 5 * 60 * 1000

export function openCrowd(config: CrowdConfig): Crowd {
  return {
    config,
    pool: new pg.Pool({ connectionString: config.databaseUrl, max: 2 }),
    redis: new Redis(config.redisUrl),
    proxy: new ProxyLayer(config.apiUrls, connectionsPerInstance),
    signers: { session: sessionSigner(config.sessionKey), challenge: challengeMinter(config.sessionKey) },
  }
}

export async function closeCrowd({ pool, redis, proxy }: Crowd): Promise<void> {
  await Promise.all([pool.end(), redis.quit(), proxy.close()])
}

async function checked(crowd: Crowd, drop: DemoDrop, told: Told | undefined): Promise<DemoVerdict> {
  try {
    return await verdictWithin(async () => {
      const freeSlots = drop.approach === 'redis' ? await freeSlotsOf(crowd.redis, drop.id) : undefined
      return checkSettled({
        databaseUrl: crowd.config.databaseUrl,
        dropId: drop.id,
        statementTimeoutMs: checkBudgetMs,
        ...(told && { told }),
        ...(freeSlots && { freeSlots }),
      })
    }, told !== undefined)
  } catch (error) {
    console.error(`the check of drop ${String(drop.id)} failed:`, error)
    return { state: 'unchecked', reason: 'the check could not read the drop' }
  }
}

export async function runDrop(crowd: Crowd, drop: DemoDrop): Promise<DropReport> {
  const humans = Date.now() < drop.startsAt ? humansOf(drop, crowd.config, crowd.signers) : []
  const recorder = new Recorder(crowd.proxy)
  await Promise.all(humans.map((human) => actAsHuman(human, recorder)))
  const told = humans.length === 0 ? undefined : toldFrom(recorder.records, (buyer) => crowdBuyer(buyer).accountId)
  const settled = await settledBy(crowd.pool, drop.id, drop.endsAt + settleWaitMs)
  const checkFrom = Date.now()
  const verdict: DemoVerdict = settled
    ? await checked(crowd, drop, told)
    : { state: 'unchecked', reason: 'the drop did not settle within 5 minutes of its end' }
  const checkMs = Date.now() - checkFrom
  await crowd.redis.set(demoKeys(drop.id).verdict, JSON.stringify(verdict), 'EX', demoKeptForSeconds)
  return { dropId: drop.id, buyers: humans.length, holds: told?.holds.length ?? 0, orders: told?.orders.length ?? 0, checkMs, verdict }
}
