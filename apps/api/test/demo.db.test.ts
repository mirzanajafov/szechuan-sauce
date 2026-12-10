import { randomBytes } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { type DemoCurrent, type DemoDrop, type DemoLive, type DemoStartAnswer, demoKeys, verdictDueAfterTheSettleMs } from '@szechuan/contracts'
import { Redis } from 'ioredis'
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import type { ApiConfig } from '../src/config.ts'
import { DemoDropsRepository } from '../src/demo/demo-drops.repository.ts'
import { DemoLiveJob } from '../src/demo/demo-live-job.ts'
import { DemoRetention } from '../src/demo/demo-retention.ts'
import { LiveSnapshots } from '../src/demo/live-snapshots.ts'
import { DropJob } from '../src/drops/drop-job.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { RateLimits } from '../src/limits/rate-limits.ts'
import { roomKeys } from '../src/room/line-scripts.ts'
import { startWorker } from './support/apps.ts'
import { aDrop, apiConfig, never } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertRequests, insertReservation } from './support/fixtures.ts'
import { loadSlots } from './support/slots.ts'

let db: TestDatabase
let apps: NestFastifyApplication[]
let api: NestFastifyApplication
let redis: Redis

const demoOn = (url: string): ApiConfig => ({ ...apiConfig(url), limits: true, demo: { admissionRate: 100 } })

async function anApi(config: ApiConfig): Promise<NestFastifyApplication> {
  const app = await createApp(AppModule.register(config))
  await app.init()
  return app
}

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  apps = await Promise.all([anApi(demoOn(db.url)), anApi(demoOn(db.url))])
  const [first] = apps
  if (!first) throw new Error('no API instance started')
  api = first
  redis = api.get(Redis)
  return async () => {
    await Promise.all(apps.map((app) => app.close()))
  }
})

beforeEach(async () => {
  await db.pool.query(`UPDATE drops SET status = 'settled', created_at = created_at - interval '11 minutes' WHERE demo`)
})

const update = { approach: 'update', room: false } as const
const run = randomBytes(4).toString('hex')
let addresses = 0
const anAddress = () => `2001:db8:${run.slice(0, 4)}:${run.slice(4)}::${(addresses += 1).toString(16)}`
const startsOf = (address: string) => redis.get(`rl:demo-starts:${address}:1800000`)
const loading = () => Object.assign(new Error('LOADING Redis is loading the dataset in memory'), { name: 'ReplyError' })

async function start(body?: string | object, { app = api, from = anAddress() } = {}) {
  const response = await app.inject({ method: 'POST', url: '/demo/drops', remoteAddress: from, ...(body !== undefined && { payload: body }) })
  return { status: response.statusCode, answer: response.json<DemoStartAnswer>(), retryAfter: response.headers['retry-after'] }
}

async function aDemoDrop(body: object = update, from = anAddress()): Promise<DemoDrop> {
  const { status, answer } = await start(body, { from })
  if (answer.outcome !== 'started') throw new Error(`the demo drop did not start: ${String(status)} ${JSON.stringify(answer)}`)
  return answer.drop
}

const retryAfterMsOf = (answer: DemoStartAnswer) => ('retryAfterMs' in answer ? answer.retryAfterMs : undefined)

async function current(app = api) {
  const response = await app.inject({ method: 'GET', url: '/demo/drops/current' })
  return { status: response.statusCode, body: response.json<DemoCurrent>() }
}

const moveTo = (dropId: number, status: string) => db.pool.query('UPDATE drops SET status = $2 WHERE id = $1', [dropId, status])

async function unsettledDemoDrops(): Promise<number[]> {
  const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM drops WHERE demo AND status <> 'settled'`)
  return rows.map((row) => Number(row.id))
}

async function demoWorker(): Promise<NestFastifyApplication> {
  const worker = await startWorker(db, { demo: { tickMs: never } })
  onTestFinished(() => worker.close())
  return worker
}

function heldAtTheCheck(starts: number): void {
  let arrived = 0
  const { promise: everyoneChecked, resolve } = Promise.withResolvers<undefined>()
  for (const app of apps) {
    const drops = app.get(DemoDropsRepository)
    const read = drops.latest.bind(drops)
    const checks = vi.spyOn(drops, 'latest').mockImplementation(async () => {
      const latest = await read()
      if (arrived < starts) {
        arrived += 1
        if (arrived === starts) resolve(undefined)
        await everyoneChecked
      }
      return latest
    })
    onTestFinished(() => {
      checks.mockRestore()
    })
  }
}

async function storedLive(dropId: number): Promise<unknown> {
  const stored = await redis.get(demoKeys(dropId).live)
  return stored === null ? null : JSON.parse(stored)
}

async function aLineOfFive(dropId: number): Promise<void> {
  const keys = roomKeys(dropId)
  onTestFinished(async () => {
    await redis.unlink(...Object.values(keys))
  })
  await redis.zadd(keys.line, '1', 'a', '2', 'b', '3', 'c', '4', 'd', '5', 'e')
  await redis.hset(keys.cursor, 'score', '2', 'member', 'b')
  await redis.zadd(keys.stragglers, '1', 'a')
}

const roomKeysGone = (dropId: number) => redis.unlink(...Object.values(roomKeys(dropId)))

describe('the current demo drop', () => {
  it('is not found before any demo drop has started', async () => {
    expect((await current()).status).toBe(404)
  })

  it('answers the latest drop with its status from Postgres, and its verdict as pending until the crowd writes one', async () => {
    const drop = await aDemoDrop()

    expect(await current()).toEqual({ status: 200, body: { drop, live: null, verdict: { state: 'pending' }, crowd: null } })

    await redis.set(demoKeys(drop.id).verdict, JSON.stringify({ state: 'checked', told: 'checked', violations: [] }))
    expect((await current()).body.verdict).toEqual({ state: 'checked', told: 'checked', violations: [] })

    const violations = [{ invariant: 'I1', message: 'drop 1 held 1,001 units of 1,000' }]
    await redis.set(demoKeys(drop.id).verdict, JSON.stringify({ state: 'checked', told: 'none sent', violations }))
    await moveTo(drop.id, 'settled')
    expect((await current()).body).toMatchObject({ drop: { id: drop.id, status: 'settled' }, verdict: { state: 'checked', told: 'none sent', violations } })

    await redis.set(demoKeys(drop.id).verdict, JSON.stringify({ state: 'unchecked', reason: 'the check ran past its 10 s budget' }))
    expect((await current()).body.verdict).toEqual({ state: 'unchecked', reason: 'the check ran past its 10 s budget' })
  })

  it('reads a verdict that is not in Redis as pending while the crowd can still write one after the settle, and as missing after that', async () => {
    const drop = await aDemoDrop()
    const settled = { ...drop, status: 'settled' }
    const currentSettledAgo = async (ms: number) => {
      await db.pool.query(`UPDATE drops SET status = 'settled', settled_at = clock_timestamp() - $2 * interval '1 millisecond' WHERE id = $1`, [drop.id, ms])
      return (await current()).body
    }

    expect(await currentSettledAgo(verdictDueAfterTheSettleMs - 1000)).toEqual({ drop: settled, live: null, verdict: { state: 'pending' }, crowd: null })
    expect(await currentSettledAgo(verdictDueAfterTheSettleMs + 1000)).toEqual({ drop: settled, live: null, verdict: { state: 'missing' }, crowd: null })
    expect((await currentSettledAgo(2 * 24 * 60 * 60 * 1000)).verdict).toEqual({ state: 'missing' })
  })

  it.each([
    '{"clean":true}',
    '{"violations":[{"invariant":"I1"}]}',
    '{"state":"checked","violations":[]}',
    'checked',
    '{"state":"pending"}',
    '{"state":"missing"}',
  ])('fails loudly on a verdict the crowd does not write: %s', async (stored) => {
    const drop = await aDemoDrop()
    await redis.set(demoKeys(drop.id).verdict, stored)

    expect((await current()).status).toBe(500)
  })

  it("answers the crowd's live numbers once it writes them, and fails loudly on a value it does not write", async () => {
    const drop = await aDemoDrop()
    const crowd = { buyers: 300, winners: 40, holdP99Ms: 212.5, earlierLoserShare: 0.25 }

    await redis.set(demoKeys(drop.id).crowd, JSON.stringify(crowd))
    expect((await current()).body.crowd).toEqual(crowd)

    await redis.set(demoKeys(drop.id).crowd, JSON.stringify({ ...crowd, winners: -1 }))
    expect((await current()).status).toBe(500)
  })

  it.each([
    ['without its line', { line: undefined }],
    ['with a status no drop has', { status: 'open for business' }],
    ['with a negative count', { held: -1 }],
    ['of another drop', { dropId: 1 }],
  ])('fails loudly on a snapshot %s', async (_, changes) => {
    const drop = await aDemoDrop()
    const snapshot = { dropId: drop.id, status: 'selling', sellable: 3, held: 1, confirmed: 0, oversold: 0, line: null, ...changes }
    await redis.set(demoKeys(drop.id).live, JSON.stringify(snapshot))

    expect((await current()).status).toBe(500)
  })
})

describe('a demo start', () => {
  it('makes a drop of 1,000 units flagged as a demo, starting 15 s after it was made and selling for 2 minutes', async () => {
    const { status, answer } = await start(update)
    const { rows } = await db.pool.query<{ id: string; created_at: Date; opens_at: Date; starts_at: Date; ends_at: Date }>(
      `SELECT d.id, d.stock, d.approach, d.room, d.demo, d.hold_seconds, d.admission_rate, d.created_at, d.opens_at, d.starts_at, d.ends_at, s.available
       FROM drops d JOIN drop_stock s ON s.drop_id = d.id WHERE d.demo AND d.status <> 'settled'`,
    )
    const [made, ...others] = rows
    if (!made) throw new Error('no demo drop was made')

    expect(others).toEqual([])
    expect(made).toMatchObject({ stock: 1000, approach: 'update', room: false, demo: true, hold_seconds: 30, admission_rate: null, available: 1000 })
    expect(made.starts_at.getTime() - made.created_at.getTime()).toBe(15_000)
    expect(made.ends_at.getTime() - made.starts_at.getTime()).toBe(120_000)
    expect(made.opens_at).toEqual(made.starts_at)
    expect({ status, answer }).toEqual({
      status: 201,
      answer: {
        outcome: 'started',
        drop: {
          id: Number(made.id),
          approach: 'update',
          room: false,
          stock: 1000,
          status: 'scheduled',
          startsAt: made.starts_at.toISOString(),
          endsAt: made.ends_at.toISOString(),
        },
      },
    })
  })

  it('opens the room as the drop is made, at the admission rate the API was given, and gives a redis drop its slots', async () => {
    const drop = await aDemoDrop({ approach: 'redis', room: true })
    const { rows } = await db.pool.query(
      `SELECT d.opens_at = d.created_at AS opens_at_once, d.admission_rate,
         (SELECT count(*)::int FROM drop_slots WHERE drop_id = d.id) AS slots,
         EXISTS (SELECT 1 FROM drop_stock WHERE drop_id = d.id) AS has_stock_row
       FROM drops d WHERE d.id = $1`,
      [drop.id],
    )

    expect(rows).toEqual([{ opens_at_once: true, admission_rate: 100, slots: 1000, has_stock_row: false }])
  })

  it('answers 409 with the drop in the way while one runs, and while one has ended but not settled', async () => {
    const drop = await aDemoDrop()

    expect(await start(update)).toMatchObject({ status: 409, answer: { outcome: 'running', drop } })
    await moveTo(drop.id, 'ended')
    expect(await start(update)).toMatchObject({ status: 409, answer: { outcome: 'running', drop: { ...drop, status: 'ended' } } })
    expect(await unsettledDemoDrops()).toEqual([drop.id])
  })

  it('lets one of four starts that all passed the check through two API instances in, tells the rest which drop won, and leaves them their half hour', async () => {
    const visitors = [anAddress(), anAddress(), anAddress(), anAddress()]
    heldAtTheCheck(visitors.length)

    const answers = await Promise.all(visitors.map((from, index) => start(update, { app: apps[index % apps.length] ?? api, from })))

    const winners = await unsettledDemoDrops()
    const losers = visitors.filter((_, index) => answers[index]?.answer.outcome === 'running')
    expect(winners).toHaveLength(1)
    expect(answers.map(({ status }) => status).sort((a, b) => a - b)).toEqual([201, 409, 409, 409])
    expect(new Set(answers.flatMap(({ answer }) => (answer.outcome === 'running' ? [answer.drop.id] : [])))).toEqual(new Set(winners))
    expect(await Promise.all(losers.map(startsOf))).toEqual([null, null, null])
  })

  it('lets a new drop start once the drop job has settled the last one and the cooldown has passed', async () => {
    const drop = await aDemoDrop()
    await db.pool.query(
      `UPDATE drops SET opens_at = opens_at - interval '10 minutes', starts_at = starts_at - interval '10 minutes',
         ends_at = ends_at - interval '10 minutes', created_at = created_at - interval '11 minutes'
       WHERE id = $1`,
      [drop.id],
    )
    const worker = await startWorker(db)
    onTestFinished(() => worker.close())

    await worker.get(DropJob).tick()
    expect(await start(update)).toMatchObject({ status: 409, answer: { outcome: 'running', drop: { id: drop.id, status: 'ended' } } })
    await db.pool.query(`UPDATE drops SET ended_at = ended_at - interval '10 seconds' WHERE id = $1`, [drop.id])
    await worker.get(DropJob).tick()

    expect((await current()).body.drop).toMatchObject({ id: drop.id, status: 'settled' })
    expect((await start(update)).status).toBe(201)
  })

  it('answers a start within 10 minutes of the last one with 429 and the time left, though the last one settled', async () => {
    const drop = await aDemoDrop()
    await moveTo(drop.id, 'settled')

    const { status, answer, retryAfter } = await start(update)

    const leftMs = retryAfterMsOf(answer) ?? 0
    expect({ status, outcome: answer.outcome }).toEqual({ status: 429, outcome: 'cooling_down' })
    expect(leftMs).toBeGreaterThan(590_000)
    expect(leftMs).toBeLessThanOrEqual(600_000)
    expect(retryAfter).toBe(String(Math.ceil(leftMs / 1000)))
  })

  it('takes one start per address per 30 minutes, and counts an address only once its start could go ahead', async () => {
    const visitor = anAddress()
    const other = anAddress()
    const drop = await aDemoDrop(update, visitor)
    expect((await start(update, { from: other })).answer.outcome).toBe('running')
    await moveTo(drop.id, 'settled')
    expect((await start(update, { from: other })).answer.outcome).toBe('cooling_down')
    await db.pool.query(`UPDATE drops SET created_at = created_at - interval '11 minutes' WHERE id = $1`, [drop.id])

    const again = await start(update, { from: visitor })

    expect({ status: again.status, outcome: again.answer.outcome }).toEqual({ status: 429, outcome: 'rate_limited' })
    expect(retryAfterMsOf(again.answer)).toBeGreaterThan(1_790_000)
    expect(await unsettledDemoDrops()).toEqual([])
    expect(await startsOf(other)).toBeNull()
    expect((await start(update, { from: other })).status).toBe(201)
  })

  it.each([{ approach: 'fastest', room: false }, { approach: 'update' }, { approach: 'update', room: 'yes' }, { room: true }, ['update', false], undefined])(
    'refuses %o with 400, before the address is counted',
    async (body) => {
      const from = anAddress()

      expect((await start(body, { from })).status).toBe(400)
      expect(await redis.keys(`rl:demo-*:${from}:*`)).toEqual([])
      expect(await unsettledDemoDrops()).toEqual([])
    },
  )

  it('refuses an address that keeps pressing start with 429 after ten presses a minute, before reading Postgres', async () => {
    const from = anAddress()
    await aDemoDrop()
    for (let press = 1; press <= 10; press += 1) expect((await start(update, { from })).answer.outcome).toBe('running')
    const checked = vi.spyOn(api.get(DemoDropsRepository), 'latest')
    onTestFinished(() => {
      checked.mockRestore()
    })

    const pressed = await start(update, { from })

    expect({ status: pressed.status, outcome: pressed.answer.outcome }).toEqual({ status: 429, outcome: 'rate_limited' })
    expect(checked).not.toHaveBeenCalled()
  })

  it('rolls the drop back and answers 503 when Redis fails as the start is counted, so no uncounted drop stands', async () => {
    const counting = vi.spyOn(api.get(RateLimits), 'demoStart').mockRejectedValueOnce(loading())
    onTestFinished(() => {
      counting.mockRestore()
    })

    const refused = await start(update)

    expect([refused.status, refused.retryAfter]).toEqual([503, '1'])
    expect(counting).toHaveBeenCalledTimes(1)
    expect(await unsettledDemoDrops()).toEqual([])
  })

  it('answers 503 and makes no drop when Redis is down, since the limit per address fails closed', async () => {
    const down = await anApi({ ...demoOn(db.url), redisUrl: 'redis://127.0.0.1:1' })
    onTestFinished(() => down.close())

    const refused = await start(update, { app: down })

    expect([refused.status, refused.retryAfter]).toEqual([503, '1'])
    expect(await unsettledDemoDrops()).toEqual([])
  })

  it('is not there at all with DEMO off: /demo answers 404 and the worker has no demo job and no retention', async () => {
    const off = await anApi({ ...apiConfig(db.url), limits: true })
    const worker = await startWorker(db)
    onTestFinished(async () => {
      await Promise.all([off.close(), worker.close()])
    })

    expect((await start(update, { app: off })).status).toBe(404)
    expect((await current(off)).status).toBe(404)
    expect(() => worker.get(DemoLiveJob)).toThrow()
    expect(() => worker.get(DemoRetention)).toThrow()
    expect(await unsettledDemoDrops()).toEqual([])
  })
})

describe('the insert behind a demo start', () => {
  const uncounted = () => Promise.resolve(undefined)

  it('refuses a second demo drop that has not settled even after the cooldown, through the partial unique index', async () => {
    const drop = await aDemoDrop()
    await db.pool.query(`UPDATE drops SET created_at = created_at - interval '11 minutes' WHERE id = $1`, [drop.id])

    expect(await api.get(DemoDropsRepository).start(update, 100, uncounted)).toEqual({ kind: 'lost' })
    expect(await unsettledDemoDrops()).toEqual([drop.id])
  })

  it('refuses a demo drop within 10 minutes of the last one, whatever the caller checked', async () => {
    const drop = await aDemoDrop()
    await moveTo(drop.id, 'settled')

    expect(await api.get(DemoDropsRepository).start(update, 100, uncounted)).toEqual({ kind: 'lost' })
    expect(await unsettledDemoDrops()).toEqual([])
  })
})

describe('the live state', () => {
  it('is written by one worker of two, with the oversell a planted extra hold makes under naive, and kept for a day', async () => {
    const drop = await aDemoDrop({ approach: 'naive', room: false })
    await db.pool.query(`UPDATE drops SET status = 'selling', stock = 2 WHERE id = $1`, [drop.id])
    await db.pool.query('UPDATE drop_stock SET available = 0 WHERE drop_id = $1', [drop.id])
    await insertReservation(db.pool, { dropId: drop.id })
    await insertReservation(db.pool, { dropId: drop.id })
    await insertReservation(db.pool, { dropId: drop.id, status: 'confirmed', confirmedAfter: '1 second' })
    const workers = await Promise.all([demoWorker(), demoWorker()])
    const saves = workers.map((worker) => vi.spyOn(worker.get(LiveSnapshots), 'save'))

    for (const worker of workers) await worker.get(DemoLiveJob).tick()

    const live: DemoLive = { dropId: drop.id, status: 'selling', sellable: 0, held: 2, confirmed: 1, oversold: 1, line: null }
    expect(saves.reduce((total, save) => total + save.mock.calls.length, 0)).toBe(1)
    expect(await storedLive(drop.id)).toEqual(live)
    expect(await redis.ttl(demoKeys(drop.id).live)).toBeGreaterThan(86_390)
    expect((await current()).body).toMatchObject({ drop: { id: drop.id, status: 'selling' }, live })
  })

  it("counts a room drop's line from the room's keys, and what a redis drop can still sell from its free slots", async () => {
    const drop = await aDemoDrop({ approach: 'redis', room: true })
    await moveTo(drop.id, 'selling')
    await loadSlots(db.pool, redis, drop.id, [1, 2, 3])
    await aLineOfFive(drop.id)

    await (await demoWorker()).get(DemoLiveJob).tick()

    expect(await storedLive(drop.id)).toMatchObject({ sellable: 3, line: { waiting: 4, admitted: 1 } })
  })

  it('counts what a redis drop can still sell from Postgres until the reconciler has loaded its slots', async () => {
    const drop = await aDemoDrop({ approach: 'redis', room: false })
    await insertReservation(db.pool, { dropId: drop.id, slot: 1 })

    await (await demoWorker()).get(DemoLiveJob).tick()

    expect(await storedLive(drop.id)).toMatchObject({ sellable: 999, held: 1 })
  })

  it("counts a queue drop's units as sellable only while a request below its line still waits, as the drop job does", async () => {
    const drop = await aDemoDrop({ approach: 'queue', room: false })
    await moveTo(drop.id, 'selling')
    const [below, line] = await insertRequests(db.pool, drop.id, 2)
    await db.pool.query('UPDATE drop_stock SET available = 3, sold_out_from = $2 WHERE drop_id = $1', [drop.id, line?.id])
    const worker = await demoWorker()

    await worker.get(DemoLiveJob).tick()
    expect(await storedLive(drop.id)).toMatchObject({ sellable: 3 })
    await db.pool.query(`UPDATE purchase_requests SET status = 'sold_out', decided_at = clock_timestamp() WHERE id = $1`, [below?.id])
    await worker.get(DemoLiveJob).tick()

    expect(await storedLive(drop.id)).toMatchObject({ sellable: 0 })
  })

  it('never takes a lab drop for the demo: it holds no place, starts no cooldown, is never the latest and is never published', async () => {
    const drops = api.get(DropsRepository)
    const before = await drops.create(aDrop())
    const drop = await aDemoDrop()
    const after = await drops.create(aDrop())
    onTestFinished(async () => {
      await db.pool.query(`UPDATE drops SET status = 'settled' WHERE id = ANY($1)`, [[before, after]])
    })

    await (await demoWorker()).get(DemoLiveJob).tick()

    expect((await api.get(DemoDropsRepository).latest())?.id).toBe(drop.id)
    expect(await redis.exists(demoKeys(before).live, demoKeys(after).live)).toBe(0)
    expect(await storedLive(drop.id)).toMatchObject({ dropId: drop.id })
  })

  it('publishes the drop once more as it settles, with its final counts and nothing left to sell, and then stops', async () => {
    const drop = await aDemoDrop()
    const hold = await insertReservation(db.pool, { dropId: drop.id })
    const worker = await demoWorker()
    await worker.get(DemoLiveJob).tick()
    expect(await storedLive(drop.id)).toMatchObject({ status: 'scheduled', held: 1 })
    await db.pool.query(`UPDATE reservations SET status = 'expired', released_at = expires_at WHERE id = $1`, [hold])
    await moveTo(drop.id, 'settled')

    await worker.get(DemoLiveJob).tick()
    const save = vi.spyOn(worker.get(LiveSnapshots), 'save')
    await worker.get(DemoLiveJob).tick()

    expect(await storedLive(drop.id)).toMatchObject({ status: 'settled', held: 0, sellable: 0 })
    expect(save).not.toHaveBeenCalled()
  })

  it("keeps a settled room drop's line from the snapshot read while its room was there, and publishes none once that snapshot is gone", async () => {
    const drop = await aDemoDrop({ approach: 'update', room: true })
    await moveTo(drop.id, 'ended')
    await aLineOfFive(drop.id)
    const worker = await demoWorker()
    await worker.get(DemoLiveJob).tick()
    expect(await storedLive(drop.id)).toMatchObject({ status: 'ended', line: { waiting: 4, admitted: 1 } })

    await roomKeysGone(drop.id)
    await moveTo(drop.id, 'settled')
    await worker.get(DemoLiveJob).tick()
    expect(await storedLive(drop.id)).toMatchObject({ status: 'settled', line: { waiting: 4, admitted: 1 } })

    await redis.unlink(demoKeys(drop.id).live)
    await worker.get(DemoLiveJob).tick()
    expect(await storedLive(drop.id)).toMatchObject({ status: 'settled', line: null })
  })

  it("carries a room drop's last line through an ended tick once its room's keys are gone, rather than zeros", async () => {
    const drop = await aDemoDrop({ approach: 'update', room: true })
    await moveTo(drop.id, 'selling')
    await aLineOfFive(drop.id)
    const worker = await demoWorker()
    await worker.get(DemoLiveJob).tick()
    await roomKeysGone(drop.id)
    await moveTo(drop.id, 'ended')

    await worker.get(DemoLiveJob).tick()

    expect(await storedLive(drop.id)).toMatchObject({ status: 'ended', line: { waiting: 4, admitted: 1 } })
  })

  it("reads a room drop's line from its keys at the settle when the worker missed the end, not the sale's last snapshot", async () => {
    const drop = await aDemoDrop({ approach: 'update', room: true })
    await moveTo(drop.id, 'selling')
    await aLineOfFive(drop.id)
    const worker = await demoWorker()
    await worker.get(DemoLiveJob).tick()
    await redis.zadd(roomKeys(drop.id).line, '6', 'f')
    await moveTo(drop.id, 'settled')

    await worker.get(DemoLiveJob).tick()

    expect(await storedLive(drop.id)).toMatchObject({ status: 'settled', line: { waiting: 5, admitted: 1 } })
  })

  it("reads a room drop's line from its keys at the settle when no snapshot was ever published", async () => {
    const drop = await aDemoDrop({ approach: 'update', room: true })
    await aLineOfFive(drop.id)
    await moveTo(drop.id, 'settled')

    await (await demoWorker()).get(DemoLiveJob).tick()

    expect(await storedLive(drop.id)).toMatchObject({ status: 'settled', line: { waiting: 4, admitted: 1 } })
  })

  it("publishes a settled drop's final counts again from Postgres once its snapshot is gone from Redis", async () => {
    const drop = await aDemoDrop()
    await insertReservation(db.pool, { dropId: drop.id, status: 'confirmed', confirmedAfter: '1 second' })
    await moveTo(drop.id, 'settled')
    const worker = await demoWorker()
    await worker.get(DemoLiveJob).tick()
    await redis.unlink(demoKeys(drop.id).live)

    await worker.get(DemoLiveJob).tick()

    expect(await storedLive(drop.id)).toEqual({ dropId: drop.id, status: 'settled', sellable: 0, held: 0, confirmed: 1, oversold: 0, line: null })
  })
})
