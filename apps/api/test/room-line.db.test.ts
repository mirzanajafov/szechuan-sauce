import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { JoinAnswer } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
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
import { bearer, joinedTicket, joinLine, lineStatus, signed, solvedChallenge } from './support/requests.ts'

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
const issuedDirectly = (dropId: number, buyer: SessionClaims) => {
  const { challenge, difficulty } = app.get(ProofOfWork).issue({ id: dropId, endsAt: new Date(Date.now() + 60_000) }, buyer)
  return { challenge, solution: solve(challenge, difficulty).solution }
}

async function sentBeforeAndFoundAfter(dropId: number, moment: Date) {
  const buyer = await aBuyer()
  const configs = app.get(DropConfigs)
  const find = configs.find.bind(configs)
  let foundAt = 0
  const finds = vi.spyOn(configs, 'find').mockImplementation(async (id) => {
    await new Promise((resolve) => setTimeout(resolve, moment.getTime() + 50 - Date.now()))
    foundAt = Date.now()
    return find(id)
  })
  onTestFinished(() => {
    finds.mockRestore()
  })
  const sentAt = Date.now()
  const [challenge, join] = await Promise.all([
    app.inject({ method: 'POST', url: `/drops/${String(dropId)}/room/challenge`, headers: bearer(buyer) }),
    joinLine(app, dropId, buyer, issuedDirectly(dropId, buyer)),
  ])
  return { sentAt, foundAt, challenge: { status: challenge.statusCode, message: challenge.json<{ message: string }>().message }, join }
}

const keyOf = (ticket: string) => {
  const claims = new SignedTokens(sessionKeys).verify('ticket', ticket)
  return claims && 'key' in claims ? Number(claims.key) : Number.NaN
}

describe('joining the line', () => {
  it('answers a solved challenge with a ticket whose key is the one the line keeps, and keeps the first key on a second join', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()

    const first = await joinLine(app, dropId, buyer)
    expect(first.status).toBe(201)
    const ticket = first.answer.outcome === 'joined' ? first.answer.ticket : ''
    expect(Number(await redis.zscore(roomKeys(dropId).line, buyer.accountId))).toBe(keyOf(ticket))
    expect(keyOf(ticket)).toBeGreaterThanOrEqual(1)

    expect(keyOf(await joinedTicket(app, dropId, buyer))).toBe(keyOf(ticket))
  })

  it("refuses a challenge that wasn't solved or isn't the caller's, with the reason", async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const { challenge, solution } = await solvedChallenge(app, dropId, buyer)

    expect(await joinLine(app, dropId, buyer, { challenge, solution: solution.map(() => 0).slice(1) })).toEqual({
      status: 403,
      answer: { outcome: 'refused', reason: 'not solved' },
    })
    expect(await joinLine(app, dropId, await aBuyer(), { challenge, solution })).toEqual({
      status: 403,
      answer: { outcome: 'refused', reason: 'for another session' },
    })
    expect(await redis.zcard(roomKeys(dropId).line)).toBe(0)
  })

  it('answers 400 without a challenge, 404 for a missing drop, 409 for a drop without a room and ended after the end', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ended = await aRoomDrop(100, { endsAt: new Date(Date.now() - 1000) })

    expect((await joinLine(app, dropId, buyer, { solution: [] })).status).toBe(400)
    expect((await joinLine(app, dropId + 1000, buyer, { challenge: 'x', solution: [] })).status).toBe(404)
    expect((await joinLine(app, await drops.create(aDrop()), buyer, { challenge: 'x', solution: [] })).status).toBe(409)
    expect(await joinLine(app, ended, buyer, issuedDirectly(ended, buyer))).toEqual({ status: 409, answer: { outcome: 'ended' } })
  })

  it('answers not_open before the room opens, to the challenge and to a join', async () => {
    const opensAt = new Date(Date.now() + 60_000)
    const dropId = await aRoomDrop(100, { opensAt, startsAt: new Date(Date.now() + 120_000), endsAt: new Date(Date.now() + 300_000) })
    const buyer = await aBuyer()

    expect((await app.inject({ method: 'POST', url: `/drops/${String(dropId)}/room/challenge`, headers: bearer(buyer) })).statusCode).toBe(409)
    expect(await joinLine(app, dropId, buyer, issuedDirectly(dropId, buyer))).toEqual({
      status: 409,
      answer: { outcome: 'not_open', opensAt: opensAt.toISOString() },
    })
  })

  it('answers a challenge and a join that arrived before the room opens as not open, even when the drop is found after it opens', async () => {
    const opensAt = new Date(Date.now() + 3000)
    const dropId = await aRoomDrop(100, { opensAt, startsAt: new Date(Date.now() + 60_000), endsAt: new Date(Date.now() + 300_000) })

    const { sentAt, foundAt, challenge, join } = await sentBeforeAndFoundAfter(dropId, opensAt)

    expect(sentAt).toBeLessThan(opensAt.getTime())
    expect(foundAt).toBeGreaterThan(opensAt.getTime())
    expect(challenge).toEqual({ status: 409, message: `the room of drop ${String(dropId)} opens at ${opensAt.toISOString()}` })
    expect(join).toEqual({ status: 409, answer: { outcome: 'not_open', opensAt: opensAt.toISOString() } })
  })

  it('answers a challenge and a join found after the end as ended, even when they arrived before it, since a late one is refused', async () => {
    const endsAt = new Date(Date.now() + 3000)
    const dropId = await aRoomDrop(100, { endsAt })

    const { sentAt, foundAt, challenge, join } = await sentBeforeAndFoundAfter(dropId, endsAt)

    expect(sentAt).toBeLessThan(endsAt.getTime())
    expect(foundAt).toBeGreaterThan(endsAt.getTime())
    expect(challenge).toEqual({ status: 409, message: `drop ${String(dropId)} has ended, so it admits nobody` })
    expect(join).toEqual({ status: 409, answer: { outcome: 'ended' } })
  })

  it('draws a lottery key in [0, 1) for a join after the room opens and before the start', async () => {
    const dropId = await aRoomDrop(100, { startsAt: new Date(Date.now() + 60_000), endsAt: new Date(Date.now() + 300_000) })
    const key = keyOf(await joinedTicket(app, dropId, await aBuyer()))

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
    const { challenge } = await solvedChallenge(app, dropId, buyer)
    await db.pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [buyer.sessionId])

    expect(await joinLine(app, dropId, buyer, { challenge, solution: [] })).toEqual({ status: 403, answer: { outcome: 'refused', reason: 'not solved' } })
  })

  it("lets the line's keys expire ten minutes after the drop ends", async () => {
    const endsAt = Date.now() + 120_000
    const dropId = await aRoomDrop(100, { endsAt: new Date(endsAt) })
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)
    await lineStatus(app, dropId, buyer, ticket)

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
    const solved = await solvedChallenge(app, dropId, buyer)
    const first = await joinLine(app, dropId, buyer, solved)
    const replayed = await joinLine(app, dropId, buyer, solved)
    const ticketOf = (answer: JoinAnswer) => (answer.outcome === 'joined' ? answer.ticket : '')

    expect(replayed.status).toBe(201)
    expect(keyOf(ticketOf(replayed.answer))).toBe(keyOf(ticketOf(first.answer)))
    expect(await redis.zcard(roomKeys(dropId).line)).toBe(1)
  })

  it('refuses a revoked session with 401, after it solved the challenge', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const solved = await solvedChallenge(app, dropId, buyer)
    await db.pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [buyer.sessionId])

    expect((await joinLine(app, dropId, buyer, solved)).status).toBe(401)
    expect(await redis.zcard(roomKeys(dropId).line)).toBe(0)
  })
})

describe("a ticket's status", () => {
  it('counts the keys ahead, and asks for the next poll at the interval §9.3 gives, from 1 s at the front to 30 s at the back', async () => {
    const dropId = await aRoomDrop(1)
    const [first, second] = [await aBuyer(), await aBuyer()]
    const firstTicket = await joinedTicket(app, dropId, first)
    const secondTicket = await joinedTicket(app, dropId, second)
    const [front, back] = keyOf(firstTicket) < keyOf(secondTicket) ? [first, second] : [second, first]
    const [frontTicket, backTicket] = keyOf(firstTicket) < keyOf(secondTicket) ? [firstTicket, secondTicket] : [secondTicket, firstTicket]

    expect((await lineStatus(app, dropId, front, frontTicket)).answer).toEqual({ outcome: 'waiting', ahead: 0, retryAfterMs: 1000 })
    expect((await lineStatus(app, dropId, back, backTicket)).answer).toEqual({ outcome: 'waiting', ahead: 1, retryAfterMs: 1000 })

    const crowded = await aBuyer()
    const crowdedTicket = await joinedTicket(app, dropId, crowded)
    await redis.zadd(roomKeys(dropId).line, ...Array.from({ length: 100 }, (_, index) => [String(index / 1000), `ahead-${String(index)}`]).flat())
    expect((await lineStatus(app, dropId, crowded, crowdedTicket)).answer).toMatchObject({ outcome: 'waiting', retryAfterMs: 30_000 })
  })

  it('answers a poll before its time with 429 and the time left, by the Retry-After header too', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)

    expect((await lineStatus(app, dropId, buyer, ticket)).status).toBe(200)
    const early = await lineStatus(app, dropId, buyer, ticket)
    expect(early.status).toBe(429)
    expect(early.answer.outcome).toBe('too_early')
    expect(early.answer.outcome === 'too_early' && early.answer.retryAfterMs).toBeGreaterThan(900)
    expect(early.retryAfter).toBe('1')
  })

  it("forgives a poll up to 100 ms before its due time by Redis's clock, the jitter of clocks and transit, and refuses one earlier", async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)
    const dueIn = async (ms: number) => {
      const [seconds, micros] = await redis.time()
      await redis.hset(roomKeys(dropId).polled, buyer.accountId, String(Number(seconds) * 1000 + Math.floor(Number(micros) / 1000) + ms))
    }

    await dueIn(50)
    expect((await lineStatus(app, dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'waiting' })
    await dueIn(1000)
    expect(await lineStatus(app, dropId, buyer, ticket)).toMatchObject({ status: 429, answer: { outcome: 'too_early' } })
  })

  it('puts a ticket the line lost back in at its own key, which repairs a lost tail (§9.4)', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)
    await redis.del(roomKeys(dropId).line)

    expect((await lineStatus(app, dropId, buyer, ticket)).answer.outcome).toBe('waiting')
    expect(Number(await redis.zscore(roomKeys(dropId).line, buyer.accountId))).toBe(keyOf(ticket))
  })

  it("refuses a ticket that isn't one, is another session's or is for another drop", async () => {
    const dropId = await aRoomDrop()
    const other = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)

    expect((await lineStatus(app, dropId, buyer, 'forged')).answer).toEqual({ outcome: 'refused', reason: 'not a ticket' })
    expect((await lineStatus(app, dropId, buyer, signed(buyer))).answer).toEqual({ outcome: 'refused', reason: 'not a ticket' })
    expect((await lineStatus(app, dropId, await aBuyer(), ticket)).answer).toEqual({ outcome: 'refused', reason: 'for another session' })
    expect(await lineStatus(app, other, buyer, ticket)).toMatchObject({ status: 403, answer: { outcome: 'refused', reason: 'for another drop' } })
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
    const ticket = await joinedTicket(app, dropId, buyer)
    const until = Date.now() + 10_000
    await redis.zadd(roomKeys(dropId).outstanding, String(until), buyer.accountId)

    const { status: code, answer } = await lineStatus(app, dropId, buyer, ticket)
    expect(code).toBe(200)
    expect(answer).toMatchObject({ outcome: 'admitted', expiresAt: new Date(until).toISOString() })
    const admission = answer.outcome === 'admitted' ? answer.admission : ''
    expect(new SignedTokens(sessionKeys).verify('admission', admission)).toMatchObject({ drop: dropId, account: buyer.accountId, exp: until })
    expect(new SignedTokens(sessionKeys).verify('ticket', admission)).toBeUndefined()
  })

  it('is refused with 401 to a revoked session, though the controller admitted it', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)
    await redis.zadd(roomKeys(dropId).outstanding, String(Date.now() + 10_000), buyer.accountId)
    await db.pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [buyer.sessionId])

    expect((await lineStatus(app, dropId, buyer, ticket)).status).toBe(401)
  })

  it('lapses when the cursor passed the ticket and its place in outstanding is gone, which is 409', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)
    await redis.hset(roomKeys(dropId).cursor, 'score', String(keyOf(ticket) + 1), 'member', 'someone')

    expect(await lineStatus(app, dropId, buyer, ticket)).toMatchObject({ status: 409, answer: { outcome: 'lapsed' } })
  })

  it('puts a ticket the line lost back as a straggler when the cursor already passed its key, so a buyer never admitted is not told lapsed', async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)
    const { line, cursor, stragglers } = roomKeys(dropId)
    await redis.del(line)
    await redis.hset(cursor, 'score', String(keyOf(ticket) + 1), 'member', 'someone')

    expect(await lineStatus(app, dropId, buyer, ticket)).toMatchObject({ status: 200, answer: { outcome: 'waiting', ahead: 0 } })
    expect(await redis.zrange(stragglers, '0', '-1')).toEqual([buyer.accountId])
  })

  it("paces an admitted ticket's polls like a waiting one's, with a 429 before its next due time", async () => {
    const dropId = await aRoomDrop()
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)
    await redis.zadd(roomKeys(dropId).outstanding, String(Date.now() + 10_000), buyer.accountId)

    expect((await lineStatus(app, dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'admitted' })
    expect(await lineStatus(app, dropId, buyer, ticket)).toMatchObject({ status: 429, answer: { outcome: 'too_early' } })
  })

  it('counts the place from the cursor, behind any straggler the controller admits first', async () => {
    const dropId = await aRoomDrop()
    const { line, cursor, stragglers } = roomKeys(dropId)
    await redis.zadd(line, '0.1', 'admitted-1', '0.2', 'admitted-2', '0.3', 'waiting-1')
    await redis.hset(cursor, 'score', '0.2', 'member', 'admitted-2')
    await redis.zadd(stragglers, '0.15', 'straggler-1')
    const buyer = await aBuyer()
    const ticket = await joinedTicket(app, dropId, buyer)

    expect((await lineStatus(app, dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'waiting', ahead: 2 })
  })
})

describe('a sold-out line', () => {
  async function behindOne(dropId: number) {
    const { line, cursor } = roomKeys(dropId)
    await redis.zadd(line, '0.1', 'admitted-1', '0.3', 'waiting-1')
    await redis.hset(cursor, 'score', '0.1', 'member', 'admitted-1')
    const buyer = await aBuyer()
    return { buyer, ticket: await joinedTicket(app, dropId, buyer) }
  }

  function drawing(value: number) {
    const random = vi.spyOn(Math, 'random').mockReturnValue(value)
    onTestFinished(() => {
      random.mockRestore()
    })
  }

  it('keeps a ticket waiting while more holds are live than there are buyers ahead of it, paced by its place alone', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '0', 'live', '2', 'ended', '0')
    const { buyer, ticket } = await behindOne(dropId)

    expect((await lineStatus(app, dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'waiting', ahead: 1, retryAfterMs: 1000 })
  })

  it('tells a ticket sold out but not final, with its place, once as many buyers are ahead of it as holds are live, and keeps one that a hold coming back could still reach at half the admission window, whatever it draws', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '0', 'live', '1', 'ended', '0')
    const { buyer, ticket } = await behindOne(dropId)

    drawing(1 - Number.EPSILON)
    expect(await lineStatus(app, dropId, buyer, ticket)).toMatchObject({
      status: 409,
      answer: { outcome: 'sold_out', final: false, ahead: 1, retryAfterMs: 5000 },
    })
    expect(await lineStatus(app, dropId, buyer, ticket)).toMatchObject({ status: 429, answer: { outcome: 'too_early' } })
  })

  it('counts an admission granted and not yet used as a unit that can still come back, and keeps the ticket it could reach at half the admission window', async () => {
    const dropId = await aRoomDrop()
    const { supply, outstanding } = roomKeys(dropId)
    await redis.hset(supply, 'unheld', '0', 'live', '0', 'ended', '0')
    await redis.zadd(outstanding, String(Date.now() + 10_000), 'admitted-unused')
    const { buyer, ticket } = await behindOne(dropId)

    drawing(1 - Number.EPSILON)
    expect((await lineStatus(app, dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'sold_out', final: false, ahead: 1, retryAfterMs: 5000 })
  })

  it('counts an admission that has expired but whose unit the admitter still holds back, since that unit comes back within the pause', async () => {
    const dropId = await aRoomDrop()
    const { supply, outstanding } = roomKeys(dropId)
    await redis.hset(supply, 'unheld', '0', 'live', '0', 'ended', '0')
    await redis.zadd(outstanding, String(Date.now() - 3000), 'admitted-expired')
    const { buyer, ticket } = await behindOne(dropId)

    drawing(1 - Number.EPSILON)
    expect((await lineStatus(app, dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'sold_out', final: false, ahead: 1, retryAfterMs: 5000 })
  })

  it('spreads a ticket past anything that can still come back by its draw, counting no admission whose unit has already gone back, so the back of the line comes back apart', async () => {
    const dropId = await aRoomDrop()
    const { supply, outstanding } = roomKeys(dropId)
    await redis.hset(supply, 'unheld', '0', 'live', '0', 'ended', '0')
    await redis.zadd(outstanding, String(Date.now() - 10_000), 'admitted-given-back')
    const { buyer, ticket } = await behindOne(dropId)

    drawing(1 - Number.EPSILON)
    expect(await lineStatus(app, dropId, buyer, ticket)).toMatchObject({
      status: 409,
      answer: { outcome: 'sold_out', final: false, ahead: 1, retryAfterMs: 6499 },
    })
    expect(await lineStatus(app, dropId, buyer, ticket)).toMatchObject({ status: 429, answer: { outcome: 'too_early' } })
  })

  it('tells a ticket sold out but not final when nothing is live but the drop has not ended, since a unit may still be on its way back', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '0', 'live', '0', 'ended', '0')
    const { buyer, ticket } = await behindOne(dropId)

    expect((await lineStatus(app, dropId, buyer, ticket)).answer).toMatchObject({ outcome: 'sold_out', final: false })
  })

  it('tells a ticket sold out and final only once the drop has ended, when nothing can come back, with no pause to wait out', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '0', 'live', '0', 'ended', '1')
    const { buyer, ticket } = await behindOne(dropId)

    const told = await lineStatus(app, dropId, buyer, ticket)
    expect(told.status).toBe(409)
    expect(told.answer).toEqual({ outcome: 'sold_out', final: true })
  })

  it('tells a ticket the drop has ended once it has with units left that nobody can buy, as a closed queue line can', async () => {
    const dropId = await aRoomDrop()
    await redis.hset(roomKeys(dropId).supply, 'unheld', '2', 'live', '0', 'ended', '1')
    const { buyer, ticket } = await behindOne(dropId)

    expect(await lineStatus(app, dropId, buyer, ticket)).toMatchObject({ status: 409, answer: { outcome: 'ended' } })
  })
})
