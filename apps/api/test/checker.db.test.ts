import { randomUUID } from 'node:crypto'
import { checkRun, checkSettled, createChangeSlot, dropChangeSlot } from '@szechuan/invariants'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Database } from '../src/database/database.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { aDrop } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertAccount, insertReservation } from './support/fixtures.ts'

let db: TestDatabase
let drops: DropsRepository

beforeAll(async () => {
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(() => {
  const database = new Database({ url: db.url, poolSize: 2, statementTimeoutMs: 10_000 })
  drops = new DropsRepository(database)
  return () => database.onApplicationShutdown()
})

async function dropWatchedFromStart(stock: number): Promise<{ dropId: number; changeSlot: string }> {
  const dropId = await drops.create(aDrop({ stock }))
  const changeSlot = `check_${randomUUID().replaceAll('-', '')}`
  await createChangeSlot(db.url, changeSlot)
  onTestFinished(() => dropChangeSlot(db.url, changeSlot))
  return { dropId, changeSlot }
}

async function take(dropId: number, available: number): Promise<{ reservationId: string; accountId: string }> {
  const accountId = await insertAccount(db.pool)
  const client = await db.pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('UPDATE drop_stock SET available = $2 WHERE drop_id = $1', [dropId, available])
    const reservationId = await insertReservation(client, { dropId, accountId })
    await client.query('COMMIT')
    return { reservationId, accountId }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

describe('checking a run from the change stream', () => {
  it('passes a clean sale, with the time the last unit went', async () => {
    const { dropId, changeSlot } = await dropWatchedFromStart(2)
    await take(dropId, 1)
    await take(dropId, 0)

    const verdict = await checkRun({ databaseUrl: db.url, changeSlot, dropId })

    expect(verdict).toMatchObject({ violations: [], maxOversell: 0, oversellAtEnd: 0, unsold: 0, stuck: 0, longestOverdueMs: 0 })
    expect(verdict.soldOutAt).toBeInstanceOf(Date)
    expect(await checkRun({ databaseUrl: db.url, changeSlot, dropId })).toEqual(verdict)
  })

  it('catches an oversell from stale reads even after a cancel has hidden it from the end state', async () => {
    const { dropId, changeSlot } = await dropWatchedFromStart(1)
    await take(dropId, 0)
    const second = await take(dropId, 0)
    await db.pool.query(`UPDATE reservations SET status = 'cancelled', released_at = clock_timestamp() WHERE id = $1`, [second.reservationId])

    const verdict = await checkRun({ databaseUrl: db.url, changeSlot, dropId })

    expect(verdict).toMatchObject({ maxOversell: 1, oversellAtEnd: 0 })
    expect(new Set(verdict.violations.map((violation) => violation.invariant))).toEqual(new Set(['I1', 'I2']))
    expect(verdict.stuck).toBe(0)
  })

  it('holds what buyers were told against what Postgres has', async () => {
    const { dropId, changeSlot } = await dropWatchedFromStart(1)
    const { reservationId, accountId } = await take(dropId, 0)

    const verdict = await checkRun({
      databaseUrl: db.url,
      changeSlot,
      dropId,
      told: { holds: [{ accountId, idempotencyKey: 'key-0001', reservationId, expiresAt: new Date(0), heardLate: false }], orders: [reservationId] },
    })

    expect(verdict.violations.map((violation) => violation.invariant)).toEqual(['I4', 'I4'])
    expect(verdict.unknownOutcomes).toBe(0)
  })
})

describe('checking a settled drop without the change stream, as the demo crowd does', () => {
  it('passes a clean drop', async () => {
    const dropId = await drops.create(aDrop({ stock: 2 }))
    await take(dropId, 1)
    await take(dropId, 0)

    expect(await checkSettled({ databaseUrl: db.url, dropId, timeoutMs: 10_000 })).toEqual([])
  })

  it("finds an oversold end state, and a hold the crowd was told about that Postgres doesn't have", async () => {
    const dropId = await drops.create(aDrop({ stock: 1 }))
    await take(dropId, 0)
    await take(dropId, 0)
    const told = {
      holds: [{ accountId: randomUUID(), idempotencyKey: 'key-0001', reservationId: randomUUID(), expiresAt: new Date(0), heardLate: false }],
      orders: [],
    }

    const violations = await checkSettled({ databaseUrl: db.url, dropId, told, timeoutMs: 10_000 })

    expect(violations.map((violation) => violation.invariant)).toEqual(expect.arrayContaining(['I1', 'I4']))
  })

  it('ends its whole transaction at its timeout instead of waiting on a lock, so an abandoned check holds no backend', async () => {
    const dropId = await drops.create(aDrop({ stock: 1 }))
    const locker = await db.pool.connect()
    onTestFinished(async () => {
      await locker.query('ROLLBACK')
      locker.release()
    })
    await locker.query('BEGIN')
    await locker.query('LOCK TABLE reservations IN ACCESS EXCLUSIVE MODE')

    await expect(checkSettled({ databaseUrl: db.url, dropId, timeoutMs: 200 })).rejects.toThrow(/transaction timeout/)
  })
})
