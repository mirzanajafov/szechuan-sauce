import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { IssuedChallenge, JoinAnswer, StatusAnswer } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { roomKeys } from '../src/room/line-scripts.ts'
import type { SessionClaims } from '../src/sessions/session-tokens.ts'
import { SignedTokens } from '../src/tokens/signed-tokens.ts'
import { aDrop, apiConfig, sessionKeys } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { signed } from './support/requests.ts'

let db: TestDatabase
let app: NestFastifyApplication
let redis: Redis
let drops: DropsRepository

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  app = await createApp(AppModule.register(apiConfig(db.url)))
  await app.init()
  redis = app.get(Redis)
  drops = app.get(DropsRepository)
  return () => app.close()
})

async function aBuyer(): Promise<SessionClaims> {
  const buyer = { sessionId: randomUUID(), accountId: randomUUID() }
  await db.pool.query('WITH account AS (INSERT INTO accounts (id) VALUES ($1)) INSERT INTO sessions (id, account_id) VALUES ($2, $1)', [
    buyer.accountId,
    buyer.sessionId,
  ])
  return buyer
}
const aRoomDrop = (admissionRate = 100, overrides: Parameters<typeof aDrop>[0] = {}) => drops.create(aDrop({ room: true, admissionRate, ...overrides }))
const bearer = (buyer: SessionClaims) => ({ authorization: `Bearer ${signed(buyer)}` })

async function solvedChallenge(dropId: number, buyer: SessionClaims) {
  const response = await app.inject({ method: 'POST', url: `/drops/${String(dropId)}/room/challenge`, headers: bearer(buyer) })
  const { challenge, difficulty } = response.json<IssuedChallenge>()
  return { challenge, solution: solve(challenge, difficulty).solution }
}

async function join(dropId: number, buyer: SessionClaims, body?: object) {
  const response = await app.inject({
    method: 'POST',
    url: `/drops/${String(dropId)}/room/join`,
    headers: bearer(buyer),
    payload: body ?? (await solvedChallenge(dropId, buyer)),
  })
  return { status: response.statusCode, answer: response.json<JoinAnswer>() }
}

async function joinedTicket(dropId: number, buyer: SessionClaims): Promise<string> {
  const { answer } = await join(dropId, buyer)
  if (answer.outcome !== 'joined') throw new Error(`the join was answered ${answer.outcome}`)
  return answer.ticket
}

async function status(dropId: number, buyer: SessionClaims, ticket: string) {
  const response = await app.inject({ method: 'GET', url: `/drops/${String(dropId)}/room/status`, headers: { ...bearer(buyer), ticket } })
  return { status: response.statusCode, answer: response.json<StatusAnswer>(), retryAfter: response.headers['retry-after'] }
}

const keyOf = (ticket: string) => {
  const claims = new SignedTokens(sessionKeys).verify('ticket', ticket)
  return claims && 'key' in claims ? Number(claims.key) : Number.NaN
}

describe('joining the line', () => {
  it('answers a solved challenge with a ticket whose key is the one the line keeps, and keeps the first key on a second join', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()

    const first = await join(dropId, buyer)
    expect(first.status).toBe(201)
    const ticket = first.answer.outcome === 'joined' ? first.answer.ticket : ''
    expect(Number(await redis.zscore(roomKeys(dropId).line, buyer.accountId))).toBe(keyOf(ticket))
    expect(keyOf(ticket)).toBeGreaterThanOrEqual(1)

    expect(keyOf(await joinedTicket(dropId, buyer))).toBe(keyOf(ticket))
  })

  it("refuses a challenge that wasn't solved or isn't the caller's, with the reason", async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const { challenge, solution } = await solvedChallenge(dropId, buyer)

    expect(await join(dropId, buyer, { challenge, solution: solution.map(() => 0).slice(1) })).toEqual({
      status: 403,
      answer: { outcome: 'refused', reason: 'not solved' },
    })
    expect(await join(dropId, await aBuyer(), { challenge, solution })).toEqual({ status: 403, answer: { outcome: 'refused', reason: 'for another session' } })
    expect(await redis.zcard(roomKeys(dropId).line)).toBe(0)
  })

  it('answers 400 without a challenge, 404 for a missing drop, 409 for a drop without a room and ended after the end', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ending = await aRoomDrop(100, { endsAt: new Date(Date.now() + 1500) })
    const solved = await solvedChallenge(ending, buyer)

    expect((await join(dropId, buyer, { solution: [] })).status).toBe(400)
    expect((await join(dropId + 1000, buyer, { challenge: 'x', solution: [] })).status).toBe(404)
    expect((await join(await drops.create(aDrop()), buyer, { challenge: 'x', solution: [] })).status).toBe(409)
    await new Promise((resolve) => setTimeout(resolve, 1600))
    expect(await join(ending, buyer, solved)).toEqual({ status: 409, answer: { outcome: 'ended' } })
  })
})

describe('a join that repeats or comes from a revoked session', () => {
  it('gives a replayed solution the same ticket key and the same place, since a second join keeps the first key', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const solved = await solvedChallenge(dropId, buyer)
    const first = await join(dropId, buyer, solved)
    const replayed = await join(dropId, buyer, solved)
    const ticketOf = (answer: JoinAnswer) => (answer.outcome === 'joined' ? answer.ticket : '')

    expect(replayed.status).toBe(201)
    expect(keyOf(ticketOf(replayed.answer))).toBe(keyOf(ticketOf(first.answer)))
    expect(await redis.zcard(roomKeys(dropId).line)).toBe(1)
  })

  it('refuses a revoked session with 401, after it solved the challenge', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const solved = await solvedChallenge(dropId, buyer)
    await db.pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [buyer.sessionId])

    expect((await join(dropId, buyer, solved)).status).toBe(401)
    expect(await redis.zcard(roomKeys(dropId).line)).toBe(0)
  })
})

describe("a ticket's status", () => {
  it('counts the keys ahead, and asks for the next poll at the interval §9.3 gives, from 1 s at the front to 30 s at the back', async () => {
    const dropId = await aRoomDrop(1)
    const [first, second] = [await aBuyer(), await aBuyer()]
    const firstTicket = await joinedTicket(dropId, first)
    const secondTicket = await joinedTicket(dropId, second)
    const [front, back] = keyOf(firstTicket) < keyOf(secondTicket) ? [first, second] : [second, first]
    const [frontTicket, backTicket] = keyOf(firstTicket) < keyOf(secondTicket) ? [firstTicket, secondTicket] : [secondTicket, firstTicket]

    expect((await status(dropId, front, frontTicket)).answer).toEqual({ outcome: 'waiting', ahead: 0, retryAfterMs: 1000 })
    expect((await status(dropId, back, backTicket)).answer).toEqual({ outcome: 'waiting', ahead: 1, retryAfterMs: 1000 })

    const crowded = await aBuyer()
    const crowdedTicket = await joinedTicket(dropId, crowded)
    await redis.zadd(roomKeys(dropId).line, ...Array.from({ length: 100 }, (_, index) => [String(index / 1000), `ahead-${String(index)}`]).flat())
    expect((await status(dropId, crowded, crowdedTicket)).answer).toMatchObject({ outcome: 'waiting', retryAfterMs: 30_000 })
  })

  it('answers a poll before its time with 429 and the time left, by the Retry-After header too', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)

    expect((await status(dropId, buyer, ticket)).status).toBe(200)
    const early = await status(dropId, buyer, ticket)
    expect(early.status).toBe(429)
    expect(early.answer.outcome).toBe('too_early')
    expect(early.answer.outcome === 'too_early' && early.answer.retryAfterMs).toBeGreaterThan(900)
    expect(early.retryAfter).toBe('1')
  })

  it('puts a ticket the line lost back in at its own key, which repairs a lost tail (§9.4)', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)
    await redis.del(roomKeys(dropId).line)

    expect((await status(dropId, buyer, ticket)).answer.outcome).toBe('waiting')
    expect(Number(await redis.zscore(roomKeys(dropId).line, buyer.accountId))).toBe(keyOf(ticket))
  })

  it("refuses a ticket that isn't one, is another session's or is for another drop", async () => {
    const dropId = await aRoomDrop()
    const other = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)

    expect((await status(dropId, buyer, 'forged')).answer).toEqual({ outcome: 'refused', reason: 'not a ticket' })
    expect((await status(dropId, buyer, signed(buyer))).answer).toEqual({ outcome: 'refused', reason: 'not a ticket' })
    expect((await status(dropId, await aBuyer(), ticket)).answer).toEqual({ outcome: 'refused', reason: 'for another session' })
    expect(await status(other, buyer, ticket)).toMatchObject({ status: 403, answer: { outcome: 'refused', reason: 'for another drop' } })
  })
})

describe('an admission', () => {
  it('is answered to a ticket the controller admitted, signed for the session and drop until its place in outstanding expires', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)
    const until = Date.now() + 10_000
    await redis.zadd(roomKeys(dropId).outstanding, String(until), buyer.accountId)

    const { status: code, answer } = await status(dropId, buyer, ticket)
    expect(code).toBe(200)
    expect(answer).toMatchObject({ outcome: 'admitted', expiresAt: new Date(until).toISOString() })
    const admission = answer.outcome === 'admitted' ? answer.admission : ''
    expect(new SignedTokens(sessionKeys).verify('admission', admission)).toMatchObject({ drop: dropId, account: buyer.accountId, exp: until })
    expect(new SignedTokens(sessionKeys).verify('ticket', admission)).toBeUndefined()
  })

  it('is refused with 401 to a revoked session, though the controller admitted it', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)
    await redis.zadd(roomKeys(dropId).outstanding, String(Date.now() + 10_000), buyer.accountId)
    await db.pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [buyer.sessionId])

    expect((await status(dropId, buyer, ticket)).status).toBe(401)
  })

  it('lapses when the cursor passed the ticket and its place in outstanding is gone, which is 409', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)
    await redis.set(roomKeys(dropId).cursor, String(keyOf(ticket) + 1))

    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 409, answer: { outcome: 'lapsed' } })
  })

  it('counts the place from the cursor, behind any straggler the controller admits first', async () => {
    const dropId = await aRoomDrop()
    const { line, cursor, stragglers } = roomKeys(dropId)
    await redis.zadd(line, '0.1', 'admitted-1', '0.2', 'admitted-2', '0.3', 'waiting-1')
    await redis.set(cursor, '0.2')
    await redis.zadd(stragglers, '0.15', 'straggler-1')
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)

    expect((await status(dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'waiting', ahead: 2 })
  })
})

describe('a sold-out line', () => {
  it('tells a ticket sold_out and final once nothing is left and more holds are ahead of it than could come back', async () => {
    const dropId = await aRoomDrop()
    const { line, cursor, supply } = roomKeys(dropId)
    await redis.zadd(line, '0.1', 'admitted-1', '0.3', 'waiting-1')
    await redis.set(cursor, '0.1')
    await redis.hset(supply, 'available', '0', 'live', '2')
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)

    expect((await status(dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'waiting', ahead: 1 })
    await redis.hset(supply, 'live', '1')
    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
  })
})
