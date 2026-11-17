import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { roomKeys } from '../src/room/line-scripts.ts'
import { admitForMs, rebuildingMs, RoomAdmissions } from '../src/room/room-admissions.ts'
import { startWorker } from './support/apps.ts'
import { aDrop } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'

let db: TestDatabase
let worker: NestFastifyApplication
let admissions: RoomAdmissions
let redis: Redis

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  worker = await startWorker(db)
  admissions = worker.get(RoomAdmissions)
  redis = worker.get(Redis)
  return () => worker.close()
})

async function aSellingRoom(stock: number, admissionRate: number): Promise<number> {
  const dropId = await worker.get(DropsRepository).create(aDrop({ room: true, admissionRate, stock }))
  await db.pool.query(`UPDATE drops SET status = 'selling' WHERE id = $1`, [dropId])
  onTestFinished(async () => {
    await db.pool.query(`UPDATE drops SET status = 'settled' WHERE id = $1`, [dropId])
  })
  return dropId
}

async function lineUp(dropId: number, buyers: number): Promise<string[]> {
  const accounts = Array.from({ length: buyers }, (_, index) => `buyer-${String(index).padStart(3, '0')}`)
  await redis.zadd(roomKeys(dropId).line, ...accounts.flatMap((account, index) => [String((index + 1) / 1000), account]))
  return accounts
}

const outstanding = (dropId: number) => redis.zrange(roomKeys(dropId).outstanding, '0', '-1')

describe('the room controller', () => {
  it('admits by the rate and never past available minus outstanding, at every tick, and admits again as admissions lapse', async () => {
    const dropId = await aSellingRoom(3, 50)
    const accounts = await lineUp(dropId, 10)
    const now = Date.now()

    for (const at of [now, now + 100, now + 200, now + 300]) {
      await admissions.tick(at)
      expect(await redis.zcard(roomKeys(dropId).outstanding)).toBeLessThanOrEqual(3)
    }
    expect((await outstanding(dropId)).toSorted()).toEqual(accounts.slice(0, 3))
    expect(await redis.get(roomKeys(dropId).cursor)).toBe('0.003')
    expect(await redis.hgetall(roomKeys(dropId).supply)).toEqual({ available: '3', live: '0' })

    await admissions.tick(now + 100 + admitForMs + 1)
    expect((await outstanding(dropId)).toSorted()).toEqual(accounts.slice(3, 6))
    expect(await redis.get(roomKeys(dropId).cursor)).toBe('0.006')
  })

  it('carries the fraction of a rate below ten a second from tick to tick, so it admits at that rate on average', async () => {
    const dropId = await aSellingRoom(100, 25)
    await lineUp(dropId, 50)
    const now = Date.now()
    const counts: number[] = []
    for (let tick = 0; tick < 5; tick += 1) {
      const before = await redis.zcard(roomKeys(dropId).outstanding)
      await admissions.tick(now + tick * 100)
      counts.push((await redis.zcard(roomKeys(dropId).outstanding)) - before)
    }
    expect(counts).toEqual([0, 2, 3, 2, 3])
  })

  it('admits a join that landed at or below the cursor first, inside the same budget, so it never over-admits', async () => {
    const dropId = await aSellingRoom(2, 10)
    await lineUp(dropId, 5)
    const now = Date.now()
    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await redis.get(roomKeys(dropId).cursor)).toBe('0.001')

    const { line, cursor, stragglers } = roomKeys(dropId)
    await redis.joinLine(line, cursor, stragglers, '0.0005', 'late', String(Date.now() + 3_600_000))
    expect(await redis.zrange(stragglers, '0', '-1')).toEqual(['late'])

    await admissions.tick(now + 200)
    expect((await outstanding(dropId)).toSorted()).toEqual(['buyer-000', 'late'])
    expect(await redis.zcard(stragglers)).toBe(0)
    expect(await redis.get(cursor)).toBe('0.001')
  })

  it('writes the cursor to drops.room_cursor at most once a second', async () => {
    const dropId = await aSellingRoom(100, 10)
    await lineUp(dropId, 10)
    const now = Date.now()
    const saved = async () =>
      (await db.pool.query<{ room_cursor: number | null }>('SELECT room_cursor FROM drops WHERE id = $1', [dropId])).rows[0]?.room_cursor

    await admissions.tick(now)
    await admissions.tick(now + 100)
    expect(await saved()).toBe(0.001)
    await admissions.tick(now + 600)
    expect(await redis.get(roomKeys(dropId).cursor)).toBe('0.006')
    expect(await saved()).toBe(0.001)
    await admissions.tick(now + 1100)
    expect(await saved()).toBe(0.01)
  })

  it('stops admitting when Redis lost its cursor, waits a full poll interval while the polls rebuild the line, then goes on from the cursor Postgres kept', async () => {
    const dropId = await aSellingRoom(100, 10)
    const accounts = await lineUp(dropId, 10)
    await db.pool.query('UPDATE drops SET room_cursor = 0.003 WHERE id = $1', [dropId])
    const now = Date.now()

    await admissions.tick(now)
    await admissions.tick(now + rebuildingMs - 1)
    expect(await redis.zcard(roomKeys(dropId).outstanding)).toBe(0)
    expect(await redis.get(roomKeys(dropId).cursor)).toBeNull()

    await admissions.tick(now + rebuildingMs)
    expect((await outstanding(dropId)).toSorted()).toEqual(accounts.slice(3))
  })

  it('leaves a drop alone before it sells and after it ends', async () => {
    const dropId = await aSellingRoom(5, 50)
    await lineUp(dropId, 5)
    await db.pool.query(`UPDATE drops SET status = 'open' WHERE id = $1`, [dropId])
    await admissions.tick(Date.now())
    await db.pool.query(`UPDATE drops SET status = 'ended' WHERE id = $1`, [dropId])
    await admissions.tick(Date.now())
    expect(await redis.zcard(roomKeys(dropId).outstanding)).toBe(0)
  })
})
