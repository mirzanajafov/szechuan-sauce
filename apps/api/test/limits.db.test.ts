import { randomInt, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { IssuedChallenge, JoinAnswer, RateLimited } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import type { SessionClaims } from '../src/sessions/session-tokens.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { signed } from './support/requests.ts'

let db: TestDatabase
let limited: NestFastifyApplication
let unlimited: NestFastifyApplication
let redis: Redis
let roomDrop: number

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  limited = await createApp(AppModule.register({ ...apiConfig(db.url), limits: true }))
  unlimited = await createApp(AppModule.register(apiConfig(db.url)))
  await Promise.all([limited.init(), unlimited.init()])
  redis = limited.get(Redis)
  roomDrop = await limited.get(DropsRepository).create(aDrop({ room: true, admissionRate: 100, endsAt: new Date(Date.now() + 3_600_000) }))
  return async () => {
    await Promise.all([limited.close(), unlimited.close()])
  }
})

const anAddress = () => `198.18.${String(randomInt(256))}.${String(randomInt(1, 255))}`
const missingDrop = 2_000_000_000

async function aBuyer(): Promise<SessionClaims> {
  const buyer = { sessionId: randomUUID(), accountId: randomUUID() }
  await db.pool.query('WITH account AS (INSERT INTO accounts (id) VALUES ($1)) INSERT INTO sessions (id, account_id) VALUES ($2, $1)', [
    buyer.accountId,
    buyer.sessionId,
  ])
  return buyer
}

const newSession = (from: string, app = limited) => app.inject({ method: 'POST', url: '/sessions', remoteAddress: from })

const purchase = (from: string, buyer: SessionClaims, app = limited) =>
  app.inject({
    method: 'POST',
    url: `/drops/${String(missingDrop)}/purchase`,
    remoteAddress: from,
    headers: { authorization: `Bearer ${signed(buyer)}`, 'idempotency-key': randomUUID() },
  })

async function join(from: string, buyer: SessionClaims, solution?: string) {
  const headers = { authorization: `Bearer ${signed(buyer)}` }
  const issued = (
    await limited.inject({ method: 'POST', url: `/drops/${String(roomDrop)}/room/challenge`, remoteAddress: from, headers })
  ).json<IssuedChallenge>()
  const response = await limited.inject({
    method: 'POST',
    url: `/drops/${String(roomDrop)}/room/join`,
    remoteAddress: from,
    headers,
    payload: { challenge: issued.challenge, solution: solution ?? solve(issued.challenge, issued.difficulty).solution },
  })
  return { status: response.statusCode, answer: response.json<JoinAnswer>() }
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

describe('joins', () => {
  it('let an address put 3 accounts in a drop, answer a fourth capped, and charge nothing for a replay or a refused solution', async () => {
    const address = anAddress()
    const [first, second, third, fourth] = await Promise.all(Array.from({ length: 4 }, aBuyer))
    if (!first || !second || !third || !fourth) throw new Error('four buyers were asked for')

    expect((await join(address, first)).status).toBe(201)
    expect((await join(address, first)).status).toBe(201)
    expect((await join(address, second, 'not a solution')).answer.outcome).toBe('refused')
    expect((await join(address, second)).status).toBe(201)
    expect((await join(address, third)).status).toBe(201)
    expect(await join(address, fourth)).toEqual({ status: 403, answer: { outcome: 'capped' } })
    expect((await join(anAddress(), fourth)).status).toBe(201)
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

describe('the limits when Redis is down', () => {
  it('refuse new accounts with 503, since that is where bots scale, and let purchases through, so a blip loses no sale', async () => {
    const down = await createApp(AppModule.register({ ...apiConfig(db.url), redisUrl: 'redis://127.0.0.1:1', limits: true }))
    await down.init()
    try {
      expect((await newSession(anAddress(), down)).statusCode).toBe(503)
      expect((await purchase(anAddress(), await aBuyer(), down)).statusCode).toBe(404)
    } finally {
      await down.close()
    }
  })
})

describe('the limits switched off', () => {
  it('touch no counter at all', async () => {
    const address = anAddress()
    const buyer = await aBuyer()

    expect(statusesOf(await Promise.all(Array.from({ length: 4 }, () => newSession(address, unlimited))))).toEqual([201, 201, 201, 201])
    expect(statusesOf(await Promise.all(Array.from({ length: 6 }, () => purchase(address, buyer, unlimited))))).toEqual([404, 404, 404, 404, 404, 404])
    expect([...(await redis.keys(`rl:*${address}*`)), ...(await redis.keys(`rl:*${buyer.accountId}*`))]).toEqual([])
  })
})
