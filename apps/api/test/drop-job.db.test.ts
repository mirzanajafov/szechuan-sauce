import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { DropJob } from '../src/drops/drop-job.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { QueueRepository } from '../src/queue/queue.repository.ts'
import { Releases } from '../src/reservations/releases.ts'
import { slotKeys } from '../src/slots/drop-slots.ts'
import { startWorker } from './support/apps.ts'
import { aDrop } from './support/builders.ts'
import { aClient, createTestDatabase, type TestDatabase } from './support/database.ts'
import { availableIn, expireHolds, insertRequests, insertReservation, requestStatuses } from './support/fixtures.ts'

let db: TestDatabase
let worker: NestFastifyApplication
let job: DropJob
let drops: DropsRepository

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  worker = await startWorker(db)
  job = worker.get(DropJob)
  drops = worker.get(DropsRepository)
  return () => worker.close()
})

async function statusAfterTick(id: number): Promise<string | undefined> {
  await job.tick()
  return (await drops.find(id))?.status
}

describe('the drop job', () => {
  it("re-checks a queue drop's units in the move that ends it early, so a request below its line that commits after the facts were read keeps it selling", async () => {
    const id = await drops.create(aDrop({ stock: 1, approach: 'queue' }))
    expect(await statusAfterTick(id)).toBe('selling')
    const [below, line] = await insertRequests(db.pool, id, 2)
    if (!below || !line) throw new Error('inserting the requests returned none')
    const tellSoldOut = (requestId: number) =>
      db.pool.query("UPDATE purchase_requests SET status = 'sold_out', decided_at = clock_timestamp() WHERE id = $1", [requestId])
    await tellSoldOut(line.id)
    await db.pool.query('UPDATE drop_stock SET sold_out_from = $2 WHERE drop_id = $1', [id, line.id])

    expect(await drops.advance(id, 'selling', 'ended')).toBe(false)
    expect((await drops.find(id))?.status).toBe('selling')

    await tellSoldOut(below.id)
    expect(await drops.advance(id, 'selling', 'ended')).toBe(true)
    expect((await drops.find(id))?.status).toBe('ended')
  })

  it('ends a queue drop at its end time though a request below its line still waits for a unit', async () => {
    const id = await drops.create(aDrop({ stock: 1, approach: 'queue', endsAt: new Date(Date.now() - 1000) }))
    await insertRequests(db.pool, id, 1)

    expect(await statusAfterTick(id)).toBe('ended')
  })

  it('keeps a drop scheduled before its start and opens its room ahead of it', async () => {
    const plain = await drops.create(aDrop({ startsAt: new Date(Date.now() + 60_000) }))
    const roomed = await drops.create(aDrop({ room: true, admissionRate: 100, startsAt: new Date(Date.now() + 60_000) }))

    expect(await statusAfterTick(plain)).toBe('scheduled')
    expect(await statusAfterTick(roomed)).toBe('open')
  })

  it('takes a counter drop through selling, sold out, ended and settled', async () => {
    const id = await drops.create(aDrop({ stock: 1 }))
    expect(await statusAfterTick(id)).toBe('selling')

    const reservation = await insertReservation(db.pool, { dropId: id })
    await db.pool.query('UPDATE drop_stock SET available = 0 WHERE drop_id = $1', [id])
    expect(await statusAfterTick(id)).toBe('sold_out')

    await db.pool.query(`UPDATE reservations SET status = 'confirmed', confirmed_at = now() WHERE id = $1`, [reservation])
    expect(await statusAfterTick(id)).toBe('ended')
    expect(await statusAfterTick(id)).toBe('ended')

    await db.pool.query(`UPDATE drops SET ended_at = now() - interval '8 seconds' WHERE id = $1`, [id])
    expect(await statusAfterTick(id)).toBe('settled')
    expect((await drops.find(id))?.endedAt).toBeInstanceOf(Date)
  })

  it('keeps a queue drop from settling while a request is still pending, and settles it once the last one is decided', async () => {
    const id = await drops.create(aDrop({ stock: 1, approach: 'queue' }))
    const [request] = await insertRequests(db.pool, id, 1)
    if (!request) throw new Error('inserting the request returned none')
    await db.pool.query('UPDATE drop_stock SET available = 0 WHERE drop_id = $1', [id])
    expect(await statusAfterTick(id)).toBe('ended')
    await db.pool.query(`UPDATE drops SET ended_at = now() - interval '8 seconds' WHERE id = $1`, [id])
    expect(await statusAfterTick(id)).toBe('ended')

    await db.pool.query(`UPDATE purchase_requests SET status = 'sold_out', decided_at = now() WHERE id = $1`, [request.id])

    expect(await statusAfterTick(id)).toBe('settled')
  })

  it('keeps a queue drop selling while a request below its line is pending, and ends it with a unit left once only requests past the line are pending', async () => {
    const id = await drops.create(aDrop({ stock: 1, approach: 'queue' }))
    await insertRequests(db.pool, id, 3)
    const client = await aClient(db)
    const decideThenLapse = async () => {
      await worker.get(QueueRepository).decideBatch(client, id)
      await expireHolds(db.pool, worker.get(Releases), id)
    }
    await decideThenLapse()
    expect(await requestStatuses(db.pool, id)).toEqual(['reserved', 'pending', 'sold_out'])
    expect(await statusAfterTick(id)).toBe('selling')

    await decideThenLapse()
    await insertRequests(db.pool, id, 1)

    expect(await requestStatuses(db.pool, id)).toEqual(['reserved', 'reserved', 'sold_out', 'pending'])
    expect(await availableIn(db.pool, id)).toBe(1)
    expect(await statusAfterTick(id)).toBe('ended')
  })

  it('reads availability for redis from Postgres, not from a counter, flags the end in Redis, and leaves settling to the reconciler', async () => {
    const id = await drops.create(aDrop({ stock: 2, approach: 'redis' }))
    const ended = () => worker.get(Redis).exists(slotKeys(id).ended)
    await insertReservation(db.pool, { dropId: id, status: 'confirmed', slot: 1, confirmedAfter: '1 second' })
    expect(await statusAfterTick(id)).toBe('selling')
    expect(await ended()).toBe(0)

    await insertReservation(db.pool, { dropId: id, status: 'confirmed', slot: 2, confirmedAfter: '1 second' })
    expect(await statusAfterTick(id)).toBe('ended')
    expect(await ended()).toBe(1)
    expect(await statusAfterTick(id)).toBe('ended')
  })

  it('ends a counter drop without ever reaching Redis', async () => {
    const withoutRedis = await startWorker(db, { redisUrl: 'redis://127.0.0.1:1' })
    onTestFinished(() => withoutRedis.close())
    const id = await drops.create(aDrop({ stock: 1, endsAt: new Date(Date.now() + 200) }))
    await new Promise((resolve) => setTimeout(resolve, 250))

    await withoutRedis.get(DropJob).tick()

    expect((await drops.find(id))?.status).toBe('ended')
  })

  it('keeps moving the other drops when one of them fails to move, and then reports the failure', async () => {
    const failing = await drops.create(aDrop())
    const healthy = await drops.create(aDrop())
    const advance = drops.advance.bind(drops)
    vi.spyOn(drops, 'advance').mockImplementation((id, from, to) => (id === failing ? Promise.reject(new Error('lock timeout')) : advance(id, from, to)))
    onTestFinished(() => {
      vi.restoreAllMocks()
    })

    await expect(job.tick()).rejects.toThrow(`could not move drop ${String(failing)} from scheduled to selling (lock timeout)`)

    expect((await drops.find(failing))?.status).toBe('scheduled')
    expect((await drops.find(healthy))?.status).toBe('selling')
  })

  it.each(['update', 'redis'])('leaves a %s drop without its stock where it is, rather than ending it as sold out', async (approach) => {
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds)
       VALUES ('no stock', 5, $1, false, now(), now(), now() + interval '2 minutes', 10) RETURNING id`,
      [approach],
    )
    const id = Number(rows[0]?.id)

    expect(await statusAfterTick(id)).toBe('scheduled')
  })

  it('does not settle a drop when a hold committed after the facts were read but before the move', async () => {
    const id = await drops.create(aDrop({ startsAt: new Date(Date.now() - 2000), endsAt: new Date(Date.now() - 1000) }))
    expect(await statusAfterTick(id)).toBe('ended')
    await insertReservation(db.pool, { dropId: id })

    await drops.advance(id, 'ended', 'settled')

    expect((await drops.find(id))?.status).toBe('ended')
  })

  it('does not settle a queue drop when a request committed after the facts were read but before the move', async () => {
    const id = await drops.create(aDrop({ approach: 'queue', startsAt: new Date(Date.now() - 2000), endsAt: new Date(Date.now() - 1000) }))
    expect(await statusAfterTick(id)).toBe('ended')
    await insertRequests(db.pool, id, 1)

    await drops.advance(id, 'ended', 'settled')

    expect((await drops.find(id))?.status).toBe('ended')
  })

  it('ends a drop at its hard end with stock left, and waits for live holds before settling', async () => {
    const id = await drops.create(aDrop({ startsAt: new Date(Date.now() - 20_000), endsAt: new Date(Date.now() - 8000) }))
    const reservation = await insertReservation(db.pool, { dropId: id, expiresIn: '-1 second' })

    expect(await statusAfterTick(id)).toBe('ended')
    expect(await statusAfterTick(id)).toBe('ended')

    await db.pool.query(`UPDATE reservations SET status = 'expired', released_at = now() WHERE id = $1`, [reservation])
    await db.pool.query(`UPDATE drops SET ended_at = now() - interval '8 seconds' WHERE id = $1`, [id])
    expect(await statusAfterTick(id)).toBe('settled')
  })
})
