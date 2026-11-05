import { setTimeout as sleep } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { PurchaseAnswer, ReservationView } from '@szechuan/contracts'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { longestPurchaseMs, queuePollMs, queueWaitMs } from '../src/config.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import type { QueuedRequest } from '../src/queue/purchase-requests.repository.ts'
import { QueueRepository, requestsDecided } from '../src/queue/queue.repository.ts'
import { RequestDecisions } from '../src/queue/request-decisions.ts'
import type { SessionClaims } from '../src/sessions/session-tokens.ts'
import { startInstances } from './support/apps.ts'
import { aDrop } from './support/builders.ts'
import { aClient, createTestDatabase, type TestDatabase } from './support/database.ts'
import { aBuyer, insertRequests, requestStatuses } from './support/fixtures.ts'
import { poll, purchase, signed } from './support/requests.ts'
import { until } from './support/until.ts'

let db: TestDatabase
let api: NestFastifyApplication
const queue = new QueueRepository()

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  const [instance] = await startInstances(db, 4, { count: 1 })
  if (!instance) throw new Error('no instance started')
  api = instance
  return async () => {
    await api.close()
    await db.drop()
  }
})

async function aQueueDrop(stock = 1): Promise<number> {
  return api.get(DropsRepository).create(aDrop({ approach: 'queue', stock }))
}

async function enqueued(dropId: number, count: number): Promise<void> {
  await until(`${String(count)} requests in drop ${String(dropId)}`, async () => (await requestStatuses(db.pool, dropId)).length === count)
}

async function aRequestOf(dropId: number, buyer: SessionClaims): Promise<string> {
  const { rows } = await db.pool.query<{ id: string }>(
    "INSERT INTO purchase_requests (drop_id, account_id, idempotency_key, status) VALUES ($1, $2, 'key-00000001', 'pending') RETURNING id",
    [dropId, buyer.accountId],
  )
  const request = rows[0]
  if (!request) throw new Error('inserting the request returned no row')
  return request.id
}

function requestIdOf(answer: PurchaseAnswer): string {
  if (answer.outcome !== 'queued') throw new Error(`the purchase was answered ${answer.outcome}, not queued`)
  return answer.requestId
}

function reservationOf(answer: PurchaseAnswer): ReservationView {
  if (!('reservation' in answer)) throw new Error(`the purchase was answered ${answer.outcome}, with no reservation`)
  return answer.reservation
}

describe('a purchase of a queue drop', () => {
  it("is answered as soon as the consumer's batch decides it, woken by the batch's notify long before its wait ends", async () => {
    const dropId = await aQueueDrop()
    const client = await aClient(db)
    const answering = purchase(api, dropId, await aBuyer(db.pool))
    await enqueued(dropId, 1)
    await sleep(300)

    const decidedAt = Date.now()
    await queue.decideBatch(client, dropId)

    expect(await answering).toMatchObject({ status: 201, answer: { outcome: 'held' } })
    expect(Date.now() - decidedAt).toBeLessThan(queueWaitMs / 2)
  })

  it('reads its decision when its wait ends, though no notify came', async () => {
    const dropId = await aQueueDrop()
    const answering = purchase(api, dropId, await aBuyer(db.pool))
    await enqueued(dropId, 1)
    await sleep(300)

    await db.pool.query("UPDATE purchase_requests SET status = 'sold_out', decided_at = clock_timestamp() WHERE drop_id = $1", [dropId])

    expect(await answering).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
  })

  it('is answered queued with its request id when nothing decides it within the wait, and a poll answers the decision once a batch makes it', async () => {
    const dropId = await aQueueDrop()
    const buyer = await aBuyer(db.pool)
    const client = await aClient(db)
    const queued = await purchase(api, dropId, buyer)
    expect(queued.status).toBe(202)

    const polling = poll(api, requestIdOf(queued.answer), buyer)
    await sleep(300)
    await queue.decideBatch(client, dropId)

    expect(await polling).toMatchObject({ status: 200, answer: { outcome: 'held' } })
  })

  it('is answered sold out, final, once the drop has ended early, and leaves no request that nothing would decide', async () => {
    const dropId = await aQueueDrop()
    await db.pool.query("UPDATE drops SET status = 'ended', ended_at = clock_timestamp() WHERE id = $1", [dropId])

    expect(await purchase(api, dropId, await aBuyer(db.pool))).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
    expect(await requestStatuses(db.pool, dropId)).toEqual([])
  })

  it('gives two first purchases of one account at once, with different keys, one request that both answers name', async () => {
    const dropId = await aQueueDrop()
    const buyer = await aBuyer(db.pool)

    const [first, second] = await Promise.all([purchase(api, dropId, buyer), purchase(api, dropId, buyer, 'key-00000002')])

    expect(await requestStatuses(db.pool, dropId)).toEqual(['pending'])
    expect(first).toMatchObject({ status: 202, answer: { outcome: 'queued' } })
    expect(second.answer).toEqual(first.answer)
  })

  it('answers a second purchase while its request waits with queued and the same request id, whichever key it carries', async () => {
    const dropId = await aQueueDrop()
    const buyer = await aBuyer(db.pool)
    const first = await purchase(api, dropId, buyer)

    const seconds = await Promise.all([purchase(api, dropId, buyer), purchase(api, dropId, buyer, 'key-00000002')])

    for (const second of seconds) expect(second).toMatchObject({ status: 202, answer: { outcome: 'queued', requestId: requestIdOf(first.answer) } })
  })

  it('answers a second purchase of a reserved request with its hold, as a replay for the same key and as already reserved for another', async () => {
    const dropId = await aQueueDrop()
    const buyer = await aBuyer(db.pool)
    const client = await aClient(db)
    const answering = purchase(api, dropId, buyer)
    await enqueued(dropId, 1)
    await queue.decideBatch(client, dropId)
    const reservation = reservationOf((await answering).answer)

    expect(await purchase(api, dropId, buyer)).toMatchObject({ status: 200, answer: { outcome: 'replay', reservation } })
    expect(await purchase(api, dropId, buyer, 'key-00000002')).toMatchObject({ status: 409, answer: { outcome: 'already_reserved', reservation } })
  })

  it('answers a second purchase of a request told sold out with sold out, final, whichever key it carries', async () => {
    const dropId = await aQueueDrop(1)
    const buyer = await aBuyer(db.pool)
    const client = await aClient(db)
    await insertRequests(db.pool, dropId, 2)
    const answering = purchase(api, dropId, buyer)
    await enqueued(dropId, 3)
    await queue.decideBatch(client, dropId)
    expect(await answering).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })

    for (const key of ['key-00000001', 'key-00000002']) {
      expect(await purchase(api, dropId, buyer, key)).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
    }
  })
})

describe('a purchase of a queue drop after its end time', () => {
  it("is answered from the account's request when it has one, and ended when it has none", async () => {
    const endsAt = Date.now() + 3000
    const dropId = await api.get(DropsRepository).create(aDrop({ approach: 'queue', stock: 1, endsAt: new Date(endsAt) }))
    const buyer = await aBuyer(db.pool)
    const queued = await purchase(api, dropId, buyer)
    await until('the drop to pass its end time', () => Date.now() > endsAt + 100)

    expect(await purchase(api, dropId, buyer, 'key-00000002')).toMatchObject({ status: 202, answer: queued.answer })
    expect(await purchase(api, dropId, await aBuyer(db.pool))).toMatchObject({ status: 409, answer: { outcome: 'ended' } })
  })
})

describe('the poll of a purchase request', () => {
  it('answers like a read: 200 for a decided request, held or sold out, and 202 queued for one still waiting, never a 201 or a 409', async () => {
    const dropId = await aQueueDrop(1)
    const client = await aClient(db)
    const requests = []
    for (let made = 0; made < 3; made += 1) {
      const buyer = await aBuyer(db.pool)
      requests.push({ buyer, id: await aRequestOf(dropId, buyer) })
    }
    await queue.decideBatch(client, dropId)

    const polls = await Promise.all(requests.map(({ buyer, id }) => poll(api, id, buyer)))

    expect(polls.map(({ status, answer }) => [status, answer.outcome])).toEqual([
      [200, 'held'],
      [202, 'queued'],
      [200, 'sold_out'],
    ])
  })

  it("answers only the request's own account, and refuses an id that isn't one", async () => {
    const dropId = await aQueueDrop()
    const buyer = await aBuyer(db.pool)
    const requestId = requestIdOf((await purchase(api, dropId, buyer)).answer)

    expect((await poll(api, requestId, await aBuyer(db.pool))).status).toBe(404)
    expect((await poll(api, '999999999', buyer)).status).toBe(404)
    expect((await poll(api, 'not-an-id', buyer)).status).toBe(400)
  })
})

describe("an API instance's listener for the queue's decisions", () => {
  it('is one connection, opened by the first purchase of a queue drop and never by the other approaches', async () => {
    const [fresh] = await startInstances(db, 4, { count: 1 })
    if (!fresh) throw new Error('no instance started')
    onTestFinished(() => fresh.close())
    const listeners = async () =>
      (await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'queue decisions'")).rowCount
    const before = (await listeners()) ?? 0

    await purchase(fresh, await api.get(DropsRepository).create(aDrop({ approach: 'update' })), await aBuyer(db.pool))
    expect(await listeners()).toBe(before)

    const dropId = await aQueueDrop()
    await Promise.all([purchase(fresh, dropId, await aBuyer(db.pool)), purchase(fresh, dropId, await aBuyer(db.pool))])
    expect(await listeners()).toBe(before + 1)
  })
})

describe("a waiting request's races with the listener", () => {
  async function aFreshInstance(): Promise<NestFastifyApplication> {
    const [fresh] = await startInstances(db, 4, { count: 1 })
    if (!fresh) throw new Error('no instance started')
    onTestFinished(() => fresh.close())
    return fresh
  }

  async function listening(): Promise<number> {
    const { rows } = await db.pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'queue decisions' AND query LIKE 'LISTEN%'",
    )
    return rows[0]?.count ?? 0
  }

  async function tellSoldOutAndAnnounce(dropId: number): Promise<void> {
    await db.pool.query("UPDATE purchase_requests SET status = 'sold_out', decided_at = clock_timestamp() WHERE drop_id = $1", [dropId])
    await db.pool.query('SELECT pg_notify($1, $2)', [requestsDecided, String(dropId)])
  }

  async function aPendingRequest(): Promise<QueuedRequest> {
    const dropId = await aQueueDrop()
    return { id: Number(await aRequestOf(dropId, await aBuyer(db.pool))), dropId, decision: { status: 'pending' } }
  }

  it('re-reads its drop when its decision was announced while it was being read, rather than wait out its wait', async () => {
    const decisions = (await aFreshInstance()).get(RequestDecisions)
    const request = await aPendingRequest()
    const before = await listening()
    decisions.notifiesSoFar()
    await until('the listener to listen', async () => (await listening()) > before)
    const since = decisions.notifiesSoFar()
    await tellSoldOutAndAnnounce(request.dropId)
    await sleep(200)

    const startedAt = Date.now()
    const answered = await decisions.waitFor(request, since, queueWaitMs, Date.now() + longestPurchaseMs)

    expect(answered.decision.status).toBe('sold_out')
    expect(Date.now() - startedAt).toBeLessThan(queueWaitMs / 2)
  })

  it('re-reads its drop when it was read before the listener took effect and its decision was announced before then', async () => {
    const decisions = (await aFreshInstance()).get(RequestDecisions)
    const request = await aPendingRequest()
    const before = await listening()
    await tellSoldOutAndAnnounce(request.dropId)
    const since = decisions.notifiesSoFar()
    await until('the listener to listen', async () => (await listening()) > before)
    await sleep(200)

    const startedAt = Date.now()
    const answered = await decisions.waitFor(request, since, queueWaitMs, Date.now() + longestPurchaseMs)

    expect(answered.decision.status).toBe('sold_out')
    expect(Date.now() - startedAt).toBeLessThan(queueWaitMs / 2)
  })

  it('is reopened by the next request after the listener was lost, and hears decisions by notify again', async () => {
    const decisions = (await aFreshInstance()).get(RequestDecisions)
    const before = await listening()
    decisions.notifiesSoFar()
    await until('the listener to listen', async () => (await listening()) > before)
    await db.pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'queue decisions'")
    await until('every listener to be gone', async () => (await listening()) === 0)
    const request = await aPendingRequest()

    await until('the next request to open the listener again', async () => {
      decisions.notifiesSoFar()
      return (await listening()) > 0
    })
    const answering = decisions.waitFor(request, decisions.notifiesSoFar(), queueWaitMs, Date.now() + longestPurchaseMs)
    await sleep(300)
    const announcedAt = Date.now()
    await tellSoldOutAndAnnounce(request.dropId)

    expect((await answering).decision.status).toBe('sold_out')
    expect(Date.now() - announcedAt).toBeLessThan(queueWaitMs / 2)
  })

  it('is answered by its deadline though its wait is longer, and at once when its deadline has passed', async () => {
    const decisions = (await aFreshInstance()).get(RequestDecisions)
    const request = await aPendingRequest()

    const startedAt = Date.now()
    const answered = await decisions.waitFor(request, decisions.notifiesSoFar(), queuePollMs, Date.now() + 300)
    const late = await decisions.waitFor(request, decisions.notifiesSoFar(), queuePollMs, Date.now() - 1)

    expect([answered.decision.status, late.decision.status]).toEqual(['pending', 'pending'])
    expect(Date.now() - startedAt).toBeLessThan(queuePollMs / 2)
  })

  it('is answered queued at once when its instance shuts down, rather than hold the shutdown until its poll ends', async () => {
    const fresh = await aFreshInstance()
    const dropId = await aQueueDrop()
    const buyer = await aBuyer(db.pool)
    const requestId = await aRequestOf(dropId, buyer)
    const polling = fetch(`${await fresh.getUrl()}/purchase-requests/${requestId}`, { headers: { authorization: `Bearer ${signed(buyer)}` } })
    await sleep(300)

    const closingAt = Date.now()
    await fresh.close()

    expect((await polling).status).toBe(202)
    expect(Date.now() - closingAt).toBeLessThan(queuePollMs / 2)
  })
})
