import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { IssuedChallenge, JoinAnswer, StatusAnswer } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { DropConfigs } from '../src/drops/drop-configs.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { roomKeys, roomKeysOutliveTheDropMs } from '../src/room/line-scripts.ts'
import { ProofOfWork } from '../src/room/proof-of-work.ts'
import { hasRoom, RoomLine } from '../src/room/room-line.ts'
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

const issuedDirectly = (dropId: number, buyer: SessionClaims) => {
  const { challenge, difficulty } = app.get(ProofOfWork).issue({ id: dropId, endsAt: new Date(Date.now() + 60_000) }, buyer)
  return { challenge, solution: solve(challenge, difficulty).solution }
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
    const ended = await aRoomDrop(100, { endsAt: new Date(Date.now() - 1000) })

    expect((await join(dropId, buyer, { solution: [] })).status).toBe(400)
    expect((await join(dropId + 1000, buyer, { challenge: 'x', solution: [] })).status).toBe(404)
    expect((await join(await drops.create(aDrop()), buyer, { challenge: 'x', solution: [] })).status).toBe(409)
    expect(await join(ended, buyer, issuedDirectly(ended, buyer))).toEqual({ status: 409, answer: { outcome: 'ended' } })
  })

  it('answers not_open before the room opens, to the challenge and to a join', async () => {
    const opensAt = new Date(Date.now() + 60_000)
    const dropId = await aRoomDrop(100, { opensAt, startsAt: new Date(Date.now() + 120_000), endsAt: new Date(Date.now() + 300_000) })
    const buyer = await aBuyer()

    expect((await app.inject({ method: 'POST', url: `/drops/${String(dropId)}/room/challenge`, headers: bearer(buyer) })).statusCode).toBe(409)
    expect(await join(dropId, buyer, issuedDirectly(dropId, buyer))).toEqual({ status: 409, answer: { outcome: 'not_open', opensAt: opensAt.toISOString() } })
  })

  it('draws a lottery key in [0, 1) for a join after the room opens and before the start', async () => {
    const dropId = await aRoomDrop(100, { startsAt: new Date(Date.now() + 60_000), endsAt: new Date(Date.now() + 300_000) })
    const key = keyOf(await joinedTicket(dropId, await aBuyer()))

    expect(key).toBeGreaterThanOrEqual(0)
    expect(key).toBeLessThan(1)
  })

  describe('on an API run with LINE_ORDER=arrival, the order E4 measures the lottery against', () => {
    let arrival: NestFastifyApplication
    beforeAll(async () => {
      arrival = await createApp(AppModule.register({ ...apiConfig(db.url), lineOrder: 'arrival' }))
      await arrival.init()
      return () => arrival.close()
    })
    const openedDrop = () =>
      aRoomDrop(100, { opensAt: new Date(Date.now() - 1000), startsAt: new Date(Date.now() + 60_000), endsAt: new Date(Date.now() + 300_000) })
    const joinedKey = async (dropId: number, joiner?: SessionClaims) => {
      const buyer = joiner ?? (await aBuyer())
      const response = await arrival.inject({
        method: 'POST',
        url: `/drops/${String(dropId)}/room/join`,
        headers: bearer(buyer),
        payload: issuedDirectly(dropId, buyer),
      })
      const answer = response.json<JoinAnswer>()
      return answer.outcome === 'joined' ? keyOf(answer.ticket) : Number.NaN
    }

    it("ranks joins before the start in the order they reach the line, ahead of a join in the start's own millisecond", async () => {
      const dropId = await openedDrop()
      const early = await Promise.all(Array.from({ length: 8 }, () => aBuyer()))
      const keys: number[] = []
      for (const buyer of early) keys.push(await joinedKey(dropId, buyer))
      const drop = await arrival.get(DropConfigs).find(dropId)
      if (!drop || !hasRoom(drop)) throw new Error(`drop ${String(dropId)} has no room`)
      const late = await aBuyer()
      const { challenge, solution } = issuedDirectly(dropId, late)
      const atTheStart = await arrival.get(RoomLine).join(drop, late, '127.0.0.1', challenge, solution, drop.startsAt.getTime())

      expect(keys).toEqual(keys.toSorted((a, b) => a - b))
      expect(new Set(keys).size).toBe(keys.length)
      expect(Math.min(...keys)).toBeGreaterThan(0)
      expect(Math.max(...keys)).toBeLessThan(1)
      expect(atTheStart.outcome === 'joined' ? keyOf(atTheStart.ticket) : Number.NaN).toBeGreaterThanOrEqual(1)
      expect(await redis.zrange(roomKeys(dropId).line, '0', '-1')).toEqual([...early.map((buyer) => buyer.accountId), late.accountId])
    })

    it('ranks each new human by the order they first joined, and gives a rejoin its first rank back without taking one, so the next human gets the next rank', async () => {
      const dropId = await openedDrop()
      const first = await aBuyer()

      expect(await joinedKey(dropId, first)).toBe(1 / 2 ** 32)
      expect(await joinedKey(dropId, first)).toBe(1 / 2 ** 32)
      expect(await joinedKey(dropId)).toBe(2 / 2 ** 32)
    })

    it('gives joins that reach it at the same moment places of their own, so no tie is left to the account ids', async () => {
      const dropId = await openedDrop()
      const keys = await Promise.all(Array.from({ length: 20 }, () => joinedKey(dropId)))

      expect(new Set(keys).size).toBe(keys.length)
      expect(keys.every((key) => key > 0 && key < 1)).toBe(true)
    })
  })

  it('checks the solution before it reads the session, so a forged join costs no database read', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const { challenge } = await solvedChallenge(dropId, buyer)
    await db.pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [buyer.sessionId])

    expect(await join(dropId, buyer, { challenge, solution: [] })).toEqual({ status: 403, answer: { outcome: 'refused', reason: 'not solved' } })
  })

  it("lets the line's keys expire ten minutes after the drop ends", async () => {
    const endsAt = Date.now() + 120_000
    const dropId = await aRoomDrop(100, { endsAt: new Date(endsAt) })
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)
    await status(dropId, buyer, ticket)

    for (const key of [roomKeys(dropId).line, roomKeys(dropId).polled]) {
      const expiresAt = Date.now() + (await redis.pttl(key))
      expect(Math.abs(expiresAt - (endsAt + roomKeysOutliveTheDropMs))).toBeLessThan(5000)
    }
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

  it("forgives a poll up to 100 ms before its due time by Redis's clock, the jitter of clocks and transit, and refuses one earlier", async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)
    const dueIn = async (ms: number) => {
      const [seconds, micros] = await redis.time()
      await redis.hset(roomKeys(dropId).polled, buyer.accountId, String(Number(seconds) * 1000 + Math.floor(Number(micros) / 1000) + ms))
    }

    await dueIn(50)
    expect((await status(dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'waiting' })
    await dueIn(1000)
    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 429, answer: { outcome: 'too_early' } })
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

  it('answers 400 to a poll without the Ticket header', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const response = await app.inject({ method: 'GET', url: `/drops/${String(dropId)}/room/status`, headers: bearer(buyer) })

    expect(response.statusCode).toBe(400)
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
    await redis.hset(roomKeys(dropId).cursor, 'score', String(keyOf(ticket) + 1), 'member', 'someone')

    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 409, answer: { outcome: 'lapsed' } })
  })

  it('puts a ticket the line lost back as a straggler when the cursor already passed its key, so a buyer never admitted is not told lapsed', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)
    const { line, cursor, stragglers } = roomKeys(dropId)
    await redis.del(line)
    await redis.hset(cursor, 'score', String(keyOf(ticket) + 1), 'member', 'someone')

    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 200, answer: { outcome: 'waiting', ahead: 0 } })
    expect(await redis.zrange(stragglers, '0', '-1')).toEqual([buyer.accountId])
  })

  it("paces an admitted ticket's polls like a waiting one's, with a 429 before its next due time", async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)
    await redis.zadd(roomKeys(dropId).outstanding, String(Date.now() + 10_000), buyer.accountId)

    expect((await status(dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'admitted' })
    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 429, answer: { outcome: 'too_early' } })
  })

  it('counts the place from the cursor, behind any straggler the controller admits first', async () => {
    const dropId = await aRoomDrop()
    const { line, cursor, stragglers } = roomKeys(dropId)
    await redis.zadd(line, '0.1', 'admitted-1', '0.2', 'admitted-2', '0.3', 'waiting-1')
    await redis.hset(cursor, 'score', '0.2', 'member', 'admitted-2')
    await redis.zadd(stragglers, '0.15', 'straggler-1')
    const buyer = await aBuyer()
    const ticket = await joinedTicket(dropId, buyer)

    expect((await status(dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'waiting', ahead: 2 })
  })
})

describe('a sold-out line', () => {
  async function behindOne(dropId: number) {
    const { line, cursor } = roomKeys(dropId)
    await redis.zadd(line, '0.1', 'admitted-1', '0.3', 'waiting-1')
    await redis.hset(cursor, 'score', '0.1', 'member', 'admitted-1')
    const buyer = await aBuyer()
    return { buyer, ticket: await joinedTicket(dropId, buyer) }
  }

  it('keeps a ticket waiting while more holds are live than there are buyers ahead of it', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '0', 'live', '2', 'ended', '0')
    const { buyer, ticket } = await behindOne(dropId)

    expect((await status(dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'waiting', ahead: 1 })
  })

  it('tells a ticket sold out but not final while any hold is live, however many are ahead, and paces its next poll no sooner than half the admission window, since only a unit coming back can admit it', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '0', 'live', '1', 'ended', '0')
    const { buyer, ticket } = await behindOne(dropId)

    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: false, ahead: 1, retryAfterMs: 5000 } })
    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 429, answer: { outcome: 'too_early' } })
  })

  it('tells a ticket sold out but not final when nothing is live but the drop has not ended, since a unit may still be on its way back', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '0', 'live', '0', 'ended', '0')
    const { buyer, ticket } = await behindOne(dropId)

    expect((await status(dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'sold_out', final: false })
  })

  it('tells a ticket sold out and final only once the drop has ended, when nothing can come back', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '0', 'live', '0', 'ended', '1')
    const { buyer, ticket } = await behindOne(dropId)

    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
  })

  it('tells a ticket the drop has ended once it has with units left that nobody can buy, as a closed queue line can', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '2', 'live', '0', 'ended', '1')
    const { buyer, ticket } = await behindOne(dropId)

    expect(await status(dropId, buyer, ticket)).toMatchObject({ status: 409, answer: { outcome: 'ended' } })
  })
})
