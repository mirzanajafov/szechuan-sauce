import { type DemoTold, type DemoVerdict, demoKeptForSeconds, demoKeys } from '@szechuan/contracts'
import { checkSettled, type Told } from '@szechuan/invariants'
import { actAsHuman, labTokens, type ProxyLayer, Recorder, toldFrom } from '@szechuan/loadgen'
import { Redis } from 'ioredis'
import pg from 'pg'
import { challengeMinter, crowdBuyer } from './buyers.ts'
import type { CrowdConfig } from './config.ts'
import { humansOf, type Signers } from './crowd.ts'
import { type DemoDrop, settledBy } from './drops.ts'
import { crowdNumbers } from './live.ts'
import { checkBudgetMs, freeSlotsOf, verdictWithin } from './verdict.ts'

export interface Crowd {
  config: CrowdConfig
  pool: pg.Pool
  redis: Redis
  signers: Signers
}

export interface DropReport {
  dropId: number
  buyers: number
  holds: number
  orders: number
  limited: number
  checkMs: number
  verdict: DemoVerdict
}

const settleWaitMs = 5 * 60 * 1000
const liveEveryMs = 500

export function openCrowd(config: CrowdConfig): Crowd {
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 2 })
  pool.on('error', (error) => {
    console.error(`an idle database connection failed: ${error.message}`)
  })
  return {
    config,
    pool,
    redis: new Redis(config.redisUrl),
    signers: { session: labTokens(config.sessionKey), challenge: challengeMinter(config.sessionKey) },
  }
}

export async function closeCrowd({ pool, redis }: Crowd): Promise<void> {
  await Promise.all([pool.end(), redis.quit()])
}

export async function writeVerdict(redis: Redis, dropId: number, verdict: DemoVerdict): Promise<void> {
  await redis.set(demoKeys(dropId).verdict, JSON.stringify(verdict), 'EX', demoKeptForSeconds)
}

async function checked(crowd: Crowd, drop: DemoDrop, told: Told | undefined, coverage: DemoTold): Promise<DemoVerdict> {
  const deadline = Date.now() + checkBudgetMs
  try {
    return await verdictWithin(async () => {
      const freeSlots = drop.approach === 'redis' ? await freeSlotsOf(crowd.redis, drop.id) : undefined
      return checkSettled({
        databaseUrl: crowd.config.databaseUrl,
        dropId: drop.id,
        timeoutMs: Math.max(1, deadline - Date.now()),
        ...(told && { told }),
        ...(freeSlots && { freeSlots }),
      })
    }, coverage)
  } catch (error) {
    console.error(`the check of drop ${String(drop.id)} failed:`, error)
    return { state: 'unchecked', reason: 'the check could not read the drop' }
  }
}

export async function runDrop(crowd: Crowd, drop: DemoDrop, proxy: ProxyLayer): Promise<DropReport> {
  const humans = Date.now() < drop.startsAt ? humansOf(drop, crowd.config, crowd.signers) : []
  const sent = demoKeys(drop.id).sent
  if (humans.length > 0) await crowd.redis.set(sent, String(humans.length), 'EX', demoKeptForSeconds)
  const recorder = new Recorder(proxy)
  const arrivals = new Map(humans.map((human) => [human.buyer, human.arrivesAt]))
  const publish = async () => {
    const sentSoFar = humans.filter((human) => human.arrivesAt <= Date.now()).length
    const numbers = crowdNumbers(recorder.records, (buyer) => arrivals.get(buyer) ?? 0, sentSoFar)
    await crowd.redis.set(demoKeys(drop.id).crowd, JSON.stringify(numbers), 'EX', demoKeptForSeconds)
  }
  const ticker = setInterval(() => {
    publish().catch((error: unknown) => {
      console.error(`the crowd could not write drop ${String(drop.id)}'s live numbers:`, error)
    })
  }, liveEveryMs)
  try {
    await Promise.all(humans.map((human) => actAsHuman(human, recorder)))
    await proxy.close()
  } finally {
    clearInterval(ticker)
  }
  if (humans.length > 0) await publish()
  const told = humans.length === 0 ? undefined : toldFrom(recorder.records, (buyer) => crowdBuyer(buyer).accountId)
  const coverage: DemoTold = told ? 'checked' : (await crowd.redis.exists(sent)) === 1 ? 'unknown' : 'none sent'

  if (!(await settledBy(crowd.pool, drop.id, drop.endsAt + settleWaitMs))) {
    await writeVerdict(crowd.redis, drop.id, { state: 'unchecked', reason: "the drop hadn't settled 5 minutes after its end, and it is checked once it does" })
    await settledBy(crowd.pool, drop.id, Number.POSITIVE_INFINITY)
  }
  const checkFrom = Date.now()
  const verdict = await checked(crowd, drop, told, coverage)
  const checkMs = Date.now() - checkFrom
  await writeVerdict(crowd.redis, drop.id, verdict)
  return {
    dropId: drop.id,
    buyers: humans.length,
    holds: told?.holds.length ?? 0,
    orders: told?.orders.length ?? 0,
    limited: recorder.records.filter((record) => record.status === 429).length,
    checkMs,
    verdict,
  }
}
