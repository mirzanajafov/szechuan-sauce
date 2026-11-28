import { randomInt, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { JoinAnswer, PurchaseAnswer, RateLimited } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { LIMITS_REDIS } from '../src/limits/rate-limits.ts'
import { Admissions } from '../src/room/admissions.ts'
import { ProofOfWork } from '../src/room/proof-of-work.ts'
import type { SessionClaims } from '../src/sessions/session-tokens.ts'
import { botMutants } from './mutants/bots.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { overridden } from './support/overridden.ts'
import { signed } from './support/requests.ts'

let db: TestDatabase
let limited: NestFastifyApplication
let unlimited: NestFastifyApplication
let redis: Redis
let roomDrop: number
let otherRoomDrop: number

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

const anHourOpen = () => ({ room: true, admissionRate: 100, endsAt: new Date(Date.now() + 3_600_000) })

beforeAll(async () => {
  limited = await createApp(AppModule.register({ ...apiConfig(db.url), limits: true }))
  unlimited = await createApp(AppModule.register(apiConfig(db.url)))
  await Promise.all([limited.init(), unlimited.init()])
  redis = limited.get(Redis)
  roomDrop = await limited.get(DropsRepository).create(aDrop(anHourOpen()))
  otherRoomDrop = await limited.get(DropsRepository).create(aDrop(anHourOpen()))
  return async () => {
    await Promise.all([limited.close(), unlimited.close()])
  }
})

const anAddress = () => `198.18.${String(randomInt(256))}.${String(randomInt(1, 255))}`
const missingDrop = 2_000_000_000
const loading = () => Object.assign(new Error('LOADING Redis is loading the dataset in memory'), { name: 'ReplyError' })
const rlKeysOf = async (subject: string) => redis.keys(`rl:*:${subject}:*`)
const timingOut = (app: NestFastifyApplication) => vi.spyOn(app.get<Redis>(LIMITS_REDIS), 'countInWindows').mockRejectedValue(new Error('Command timed out'))

async function aLimitedApp(): Promise<NestFastifyApplication> {
  const app = await createApp(AppModule.register({ ...apiConfig(db.url), limits: true }))
  await app.init()
  onTestFinished(() => app.close())
  return app
}

async function aBuyer(): Promise<SessionClaims> {
  const buyer = { sessionId: randomUUID(), accountId: randomUUID() }
  await db.pool.query('WITH account AS (INSERT INTO accounts (id) VALUES ($1)) INSERT INTO sessions (id, account_id) VALUES ($2, $1)', [
    buyer.accountId,
    buyer.sessionId,
  ])
  return buyer
}

const newSession = (from: string, app = limited) => app.inject({ method: 'POST', url: '/sessions', remoteAddress: from })

const purchase = (from: string, buyer: SessionClaims, app = limited, dropId = missingDrop, admission?: string) =>
  app.inject({
    method: 'POST',
    url: `/drops/${String(dropId)}/purchase`,
    remoteAddress: from,
    headers: { authorization: `Bearer ${signed(buyer)}`, 'idempotency-key': randomUUID(), ...(admission === undefined ? {} : { admission }) },
  })

const challenge = (from: string, buyer: SessionClaims, app = limited) =>
  app.inject({ method: 'POST', url: `/drops/${String(roomDrop)}/room/challenge`, remoteAddress: from, headers: { authorization: `Bearer ${signed(buyer)}` } })

async function join(
  from: string,
  buyer: SessionClaims,
  { app = limited, dropId = roomDrop, solution }: { app?: NestFastifyApplication; dropId?: number; solution?: string } = {},
) {
  const issued = limited.get(ProofOfWork).issue({ id: dropId, endsAt: new Date(Date.now() + 3_600_000) }, buyer)
  const response = await app.inject({
    method: 'POST',
    url: `/drops/${String(dropId)}/room/join`,
    remoteAddress: from,
    headers: { authorization: `Bearer ${signed(buyer)}` },
    payload: { challenge: issued.challenge, solution: solution ?? solve(issued.challenge, issued.difficulty).solution },
  })
  return { status: response.statusCode, answer: response.json<JoinAnswer>(), retryAfter: response.headers['retry-after'] }
}

const statusesOf = (responses: readonly { statusCode: number }[]) => responses.map(({ statusCode }) => statusCode).toSorted()

describe('new accounts', () => {
  it('let an address make 3 an hour, answer the fourth 429 with the time left in its window, and count each address apart', async () => {
    const address = anAddress()
    const made = [await newSession(address), await newSession(address), await newSession(address)]
    const fourth = await newSession(address)

    expect(statusesOf(made)).toEqual([201, 201, 201])
    expect(fourth.statusCode).toBe(429)
    const answer = fourth.json<RateLimited>()
    expect(answer.outcome).toBe('rate_limited')
    expect(answer.retryAfterMs).toBeGreaterThan(3_590_000)
    expect(answer.retryAfterMs).toBeLessThanOrEqual(3_600_000)
    expect(fourth.headers['retry-after']).toBe(String(Math.ceil(answer.retryAfterMs / 1000)))
    expect((await newSession(anAddress())).statusCode).toBe(201)
  })

  it("let the address make accounts again once its window's key has expired", async () => {
    const address = anAddress()
    for (let made = 0; made < 4; made += 1) await newSession(address)
    expect((await newSession(address)).statusCode).toBe(429)

    await redis.pexpire(`rl:accounts:${address}:3600000`, 1)
    await sleep(20)

    expect((await newSession(address)).statusCode).toBe(201)
  })
})

describe('purchases', () => {
  it('let an account make 5 a second wherever it sends them from, answer the sixth 429, and let it buy again in the next second', async () => {
    const buyer = await aBuyer()

    expect(statusesOf(await Promise.all(Array.from({ length: 6 }, () => purchase(anAddress(), buyer))))).toEqual([404, 404, 404, 404, 404, 429])
    await sleep(1100)
    expect((await purchase(anAddress(), buyer)).statusCode).toBe(404)
  })

  it('let an address make 20 a second across its accounts, and answer the twenty-first 429', async () => {
    const address = anAddress()
    const buyers = await Promise.all(Array.from({ length: 21 }, aBuyer))

    const statuses = statusesOf(await Promise.all(buyers.map((buyer) => purchase(address, buyer))))

    expect(statuses.filter((status) => status === 404)).toHaveLength(20)
    expect(statuses.filter((status) => status === 429)).toHaveLength(1)
  })
})

describe('challenges', () => {
  it('let an account ask 5 times a minute and an address 20 times, before the session is even read', async () => {
    const buyer = await aBuyer()
    const asked = statusesOf(await Promise.all(Array.from({ length: 6 }, () => challenge(anAddress(), buyer))))
    const address = anAddress()
    const buyers = await Promise.all(Array.from({ length: 21 }, aBuyer))
    const fromOneAddress: number[] = []
    for (const each of buyers) fromOneAddress.push((await challenge(address, each)).statusCode)

    expect(asked).toEqual([201, 201, 201, 201, 201, 429])
    expect(fromOneAddress).toEqual([...Array.from({ length: 20 }, () => 201), 429])
  })
})

describe('joins', () => {
  it('let an address put 3 accounts in a drop, answer a fourth capped, and charge nothing for a replay or a refused solution', async () => {
    const address = anAddress()
    const [first, second, third, fourth] = await Promise.all(Array.from({ length: 4 }, aBuyer))
    if (!first || !second || !third || !fourth) throw new Error('four buyers were asked for')

    expect((await join(address, first)).status).toBe(201)
    expect((await join(address, first)).status).toBe(201)
    expect((await join(address, second, { solution: 'not a solution' })).answer.outcome).toBe('refused')
    expect((await join(address, second)).status).toBe(201)
    expect((await join(address, third)).status).toBe(201)
    expect(await join(address, fourth)).toMatchObject({ status: 403, answer: { outcome: 'capped' } })
    expect((await join(anAddress(), fourth)).status).toBe(201)
    expect((await join(address, fourth, { dropId: otherRoomDrop })).status).toBe(201)
  })

  it('let an account join 5 times a minute, replays included, and answer the sixth 429 with the time left', async () => {
    const buyer = await aBuyer()
    const statuses: number[] = []
    for (let attempt = 0; attempt < 5; attempt += 1) statuses.push((await join(anAddress(), buyer)).status)
    const sixth = await join(anAddress(), buyer)

    expect(statuses).toEqual([201, 201, 201, 201, 201])
    expect(sixth.status).toBe(429)
    expect(sixth.answer).toMatchObject({ outcome: 'rate_limited' })
    expect(sixth.answer.outcome === 'rate_limited' && sixth.answer.retryAfterMs).toBeLessThanOrEqual(60_000)
  })
})

describe('the bot mutants on the limits', () => {
  let capsPerAccount: NestFastifyApplication
  let countsNoAccounts: NestFastifyApplication

  beforeAll(async () => {
    const limitedWith = (swap: (typeof botMutants)[keyof typeof botMutants]) =>
      overridden(AppModule.register({ ...apiConfig(db.url), limits: true }), [swap], { logger: false })
    ;[capsPerAccount, countsNoAccounts] = await Promise.all([limitedWith(botMutants.M13), limitedWith(botMutants.M15)])
    await Promise.all([capsPerAccount.init(), countsNoAccounts.init()])
    return async () => {
      await Promise.all([capsPerAccount.close(), countsNoAccounts.close()])
    }
  })

  it('M13, the join cap counted per account, lets a fourth account from one address into a drop, where the defended cap answers capped', async () => {
    const buyers = await Promise.all(Array.from({ length: 8 }, aBuyer))
    const joined = async (app: NestFastifyApplication, group: readonly SessionClaims[]) => {
      const from = anAddress()
      const outcomes: string[] = []
      for (const buyer of group) outcomes.push((await join(from, buyer, { app })).answer.outcome)
      return outcomes
    }

    expect(await joined(limited, buyers.slice(0, 4))).toEqual(['joined', 'joined', 'joined', 'capped'])
    expect(await joined(capsPerAccount, buyers.slice(4))).toEqual(['joined', 'joined', 'joined', 'joined'])
  })

  it('M15, no account limit, lets one address make a fourth account in its hour, where the defended limit answers 429', async () => {
    const made = async (app: NestFastifyApplication) => {
      const from = anAddress()
      const statuses: number[] = []
      for (let account = 0; account < 4; account += 1) statuses.push((await newSession(from, app)).statusCode)
      return statuses
    }

    expect(await made(limited)).toEqual([201, 201, 201, 429])
    expect(await made(countsNoAccounts)).toEqual([201, 201, 201, 201])
  })
})

describe('the limits when Redis is down', () => {
  it("refuse new accounts, challenges and joins with 503, and let a purchase with an admission hold at once, since the limiter's client doesn't wait for a Redis that isn't there", async () => {
    const down = await createApp(AppModule.register({ ...apiConfig(db.url), redisUrl: 'redis://127.0.0.1:1', limits: true }))
    await down.init()
    onTestFinished(() => down.close())
    const buyer = await aBuyer()
    const dropId = await limited.get(DropsRepository).create(aDrop({ room: true, admissionRate: 100, stock: 5 }))
    const admission = limited.get(Admissions).sign(dropId, buyer, Date.now() + 60_000)

    expect((await newSession(anAddress(), down)).statusCode).toBe(503)
    expect((await challenge(anAddress(), buyer, down)).statusCode).toBe(503)
    expect((await join(anAddress(), buyer, { app: down })).status).toBe(503)
    const startedAt = performance.now()
    const held = await purchase(anAddress(), buyer, down, dropId, admission)
    const tookMs = performance.now() - startedAt

    expect(held.statusCode).toBe(201)
    expect(held.json<PurchaseAnswer>().outcome).toBe('held')
    expect(tookMs).toBeLessThan(1000)
  })

  it('answer 503 with Retry-After on a reply that says Redis is still loading, on new accounts and joins alike', async () => {
    const counting = vi.spyOn(limited.get<Redis>(LIMITS_REDIS), 'countInWindows').mockRejectedValue(loading())
    onTestFinished(() => {
      counting.mockRestore()
    })

    const session = await newSession(anAddress())
    const joined = await join(anAddress(), await aBuyer())

    expect([session.statusCode, session.headers['retry-after']]).toEqual([503, '1'])
    expect([joined.status, joined.retryAfter]).toEqual([503, '1'])
  })

  it('count purchases in the instance while Redis times out, still at 5 a second per account and 20 per address', async () => {
    const app = await aLimitedApp()
    timingOut(app)
    const buyer = await aBuyer()
    const address = anAddress()
    const buyers = await Promise.all(Array.from({ length: 21 }, aBuyer))

    const fromOneAccount = await Promise.all(Array.from({ length: 6 }, () => purchase(anAddress(), buyer, app)))
    const fromOneAddress = await Promise.all(buyers.map((each) => purchase(address, each, app)))
    const refused = fromOneAccount.find(({ statusCode }) => statusCode === 429)

    expect(statusesOf(fromOneAccount)).toEqual([404, 404, 404, 404, 404, 429])
    expect(refused?.json<RateLimited>().retryAfterMs).toBeLessThanOrEqual(1000)
    expect(statusesOf(fromOneAddress).filter((status) => status === 429)).toHaveLength(1)
    expect([...(await rlKeysOf(buyer.accountId)), ...(await rlKeysOf(address))]).toEqual([])
  })

  it('count in Redis again as soon as it answers, which never saw what the instance counted, so the second of the switch can let an account through twice', async () => {
    const app = await aLimitedApp()
    const counting = timingOut(app)
    const buyer = await aBuyer()

    const alone = await Promise.all(Array.from({ length: 5 }, () => purchase(anAddress(), buyer, app)))
    counting.mockRestore()
    const inRedis = await Promise.all(Array.from({ length: 6 }, () => purchase(anAddress(), buyer, app)))

    expect(statusesOf(alone)).toEqual([404, 404, 404, 404, 404])
    expect(statusesOf(inRedis)).toEqual([404, 404, 404, 404, 404, 429])
    expect(await rlKeysOf(buyer.accountId)).toHaveLength(1)
  })

  it('count on each instance apart while Redis times out, so two instances let an account through twice its 5 a second', async () => {
    const instances = [await aLimitedApp(), await aLimitedApp()]
    for (const app of instances) timingOut(app)
    const buyer = await aBuyer()

    const fromBoth = await Promise.all(instances.flatMap((app) => Array.from({ length: 6 }, () => purchase(anAddress(), buyer, app))))

    expect(statusesOf(fromBoth)).toEqual([...Array.from({ length: 10 }, () => 404), 429, 429])
  })

  it('say once a failure that the instance counts purchases alone, and how many it counted, until Redis answers again', async () => {
    const warned = vi.spyOn(Logger.prototype, 'warn')
    const logged = vi.spyOn(Logger.prototype, 'log')
    const counting = vi.spyOn(limited.get<Redis>(LIMITS_REDIS), 'countInWindows')
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const buyer = await aBuyer()
    const linesOf = (spy: typeof warned) => spy.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('this instance'))

    counting.mockRejectedValue(loading())
    for (let attempt = 0; attempt < 3; attempt += 1) expect((await purchase(anAddress(), buyer)).statusCode).toBe(404)
    counting.mockRejectedValue(new Error('OOM command not allowed when used memory > maxmemory'))
    expect((await purchase(anAddress(), buyer)).statusCode).toBe(404)
    counting.mockRestore()
    expect((await purchase(anAddress(), buyer)).statusCode).toBe(404)

    expect(linesOf(warned)).toEqual([
      "the purchase limits fell back to this instance's own counts: LOADING Redis is loading the dataset in memory",
      'purchases counted by this instance alone: 3 (LOADING Redis is loading the dataset in memory)',
      "the purchase limits fell back to this instance's own counts: OOM command not allowed when used memory > maxmemory",
    ])
    expect(linesOf(logged)).toEqual([
      'the purchase limits count in Redis again, purchases counted by this instance alone: 1 (OOM command not allowed when used memory > maxmemory)',
    ])
  })
})

describe('the limits switched off', () => {
  it('touch no counter at all, the join cap included', async () => {
    const address = anAddress()
    const buyer = await aBuyer()

    expect(statusesOf(await Promise.all(Array.from({ length: 4 }, () => newSession(address, unlimited))))).toEqual([201, 201, 201, 201])
    expect(statusesOf(await Promise.all(Array.from({ length: 6 }, () => purchase(address, buyer, unlimited))))).toEqual([404, 404, 404, 404, 404, 404])
    expect((await join(address, buyer, { app: unlimited })).status).toBe(201)
    expect([...(await rlKeysOf(address)), ...(await rlKeysOf(buyer.accountId))]).toEqual([])
  })
})
