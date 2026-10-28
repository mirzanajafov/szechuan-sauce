import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/bootstrap.ts'
import { DropJob } from '../src/drops/drop-job.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { WorkerModule } from '../src/worker.module.ts'
import { aDrop, workerConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'

let db: TestDatabase
let worker: NestFastifyApplication
let job: DropJob
let drops: DropsRepository

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  worker = await createApp(WorkerModule.register(workerConfig(db.url)))
  await worker.init()
  job = worker.get(DropJob)
  drops = worker.get(DropsRepository)
})

afterAll(async () => {
  await worker.close()
  await db.drop()
})

async function statusAfterTick(id: number): Promise<string | undefined> {
  await job.tick()
  return (await drops.find(id))?.status
}

async function hold(dropId: number, status: string, slot: number | null = null): Promise<string> {
  const account = randomUUID()
  const id = randomUUID()
  await db.pool.query('INSERT INTO accounts (id) VALUES ($1)', [account])
  await db.pool.query(
    `INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, slot, expires_at)
     VALUES ($1, $2, $3, 'key-0001', $4, $5, now() + interval '10 seconds')`,
    [id, dropId, account, status, slot],
  )
  return id
}

describe('the drop job', () => {
  it('keeps a drop scheduled before its start and opens its room ahead of it', async () => {
    const plain = await drops.create(aDrop({ startsAt: new Date(Date.now() + 60_000) }))
    const roomed = await drops.create(aDrop({ room: true, admissionRate: 100, startsAt: new Date(Date.now() + 60_000) }))

    expect(await statusAfterTick(plain)).toBe('scheduled')
    expect(await statusAfterTick(roomed)).toBe('open')
  })

  it('takes a counter drop through selling, sold out, ended and settled', async () => {
    const id = await drops.create(aDrop({ stock: 1 }))
    expect(await statusAfterTick(id)).toBe('selling')

    const reservation = await hold(id, 'held')
    await db.pool.query('UPDATE drop_stock SET available = 0 WHERE drop_id = $1', [id])
    expect(await statusAfterTick(id)).toBe('sold_out')

    await db.pool.query(`UPDATE reservations SET status = 'confirmed', confirmed_at = now() WHERE id = $1`, [reservation])
    expect(await statusAfterTick(id)).toBe('ended')
    expect(await statusAfterTick(id)).toBe('settled')
    expect((await drops.find(id))?.endedAt).toBeInstanceOf(Date)
  })

  it('reads availability for redis from Postgres, not from a counter, and leaves settling to the reconciler', async () => {
    const id = await drops.create(aDrop({ stock: 2, approach: 'redis' }))
    await hold(id, 'confirmed', 1)
    expect(await statusAfterTick(id)).toBe('selling')

    await hold(id, 'confirmed', 2)
    expect(await statusAfterTick(id)).toBe('ended')
    expect(await statusAfterTick(id)).toBe('ended')
  })

  it('ends a drop at its hard end with stock left, and waits for live holds before settling', async () => {
    const id = await drops.create(aDrop({ startsAt: new Date(Date.now() - 2000), endsAt: new Date(Date.now() - 1000) }))
    const reservation = await hold(id, 'held')

    expect(await statusAfterTick(id)).toBe('ended')
    expect(await statusAfterTick(id)).toBe('ended')

    await db.pool.query(`UPDATE reservations SET status = 'expired', released_at = now() WHERE id = $1`, [reservation])
    expect(await statusAfterTick(id)).toBe('settled')
  })
})
