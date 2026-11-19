import { type DemoCrowd, type DemoTold, type DemoVerdict, demoKeptForSeconds, demoKeys } from '@szechuan/contracts'
import { checkSettled, type Told } from '@szechuan/invariants'
import { actAsHuman, labTokens, now, type ProxyLayer, Recorder, summarize, toldFrom } from '@szechuan/loadgen'
import { Redis } from 'ioredis'
import pg from 'pg'
import { challengeMinter, crowdBuyer } from './buyers.ts'
import type { CrowdConfig } from './config.ts'
import { humansOf, type Signers } from './crowd.ts'
import { type DemoDrop, settledBy } from './drops.ts'
import { CrowdTally, crowdNumbers, writingWhile } from './live.ts'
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
  sendLagP99Ms: number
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
  const deadline = now() + checkBudgetMs
  try {
    return await verdictWithin(async () => {
      const freeSlots = drop.approach === 'redis' ? await freeSlotsOf(crowd.redis, drop.id) : undefined
      return checkSettled({
        databaseUrl: crowd.config.databaseUrl,
        dropId: drop.id,
        timeoutMs: Math.max(1, deadline - now()),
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
  const humans = now() < drop.startsAt ? humansOf(drop, crowd.config, crowd.signers) : []
  const keys = demoKeys(drop.id)
  const notWritten = (error: unknown) => {
    console.error(`the crowd could not write drop ${String(drop.id)}'s live numbers:`, error)
  }
  const tally = new CrowdTally(drop.startsAt)
  const recorder = new Recorder(proxy, (record) => {
    tally.add(record)
  })
  const writeNumbers = async (numbers: DemoCrowd) => {
    await crowd.redis.set(keys.crowd, JSON.stringify(numbers), 'EX', demoKeptForSeconds)
  }
  if (humans.length === 0) {
    await proxy.close()
    await crowd.redis.unlink(keys.crowd).catch(notWritten)
  } else {
    await crowd.redis.set(keys.sent, String(humans.length), 'EX', demoKeptForSeconds)
    await writingWhile(
      async () => {
        await Promise.all(humans.map((human) => actAsHuman(human, recorder)))
        await proxy.close()
      },
      {
        tick: () => writeNumbers(tally.numbers(humans.filter((human) => human.arrivesAt <= now()).length)),
        last: () => writeNumbers(crowdNumbers(recorder.records, drop.startsAt, humans.length)),
      },
      liveEveryMs,
      notWritten,
    )
  }
  const told = humans.length === 0 ? undefined : toldFrom(recorder.records, (buyer) => crowdBuyer(buyer).accountId)
  const coverage: DemoTold = told ? 'checked' : (await crowd.redis.exists(keys.sent)) === 1 ? 'unknown' : 'none sent'

  if (!(await settledBy(crowd.pool, drop.id, drop.endsAt + settleWaitMs))) {
    await writeVerdict(crowd.redis, drop.id, { state: 'unchecked', reason: "the drop hadn't settled 5 minutes after its end, and it is checked once it does" })
    await settledBy(crowd.pool, drop.id, Number.POSITIVE_INFINITY)
  }
  const checkFrom = now()
  const verdict = await checked(crowd, drop, told, coverage)
  const checkMs = Math.round(now() - checkFrom)
  await writeVerdict(crowd.redis, drop.id, verdict)
  return {
    dropId: drop.id,
    buyers: humans.length,
    holds: told?.holds.length ?? 0,
    orders: told?.orders.length ?? 0,
    limited: recorder.records.filter((record) => record.status === 429).length,
    sendLagP99Ms: Math.round(summarize(recorder.records.map((record) => record.sentAt - record.scheduledAt)).p99),
    checkMs,
    verdict,
  }
}
