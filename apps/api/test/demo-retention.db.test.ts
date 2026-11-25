import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { beforeAll, describe, expect, it } from 'vitest'
import { DemoRetention, keptForDays } from '../src/demo/demo-retention.ts'
import type { Approach } from '../src/drops/drop-status.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { startWorker } from './support/apps.ts'
import { aDrop, never } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertAccount, insertPendingPayment, insertRequests, insertReservation } from './support/fixtures.ts'

let db: TestDatabase
let worker: NestFastifyApplication
let retention: DemoRetention
let drops: DropsRepository

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  worker = await startWorker(db, { demo: { tickMs: never } })
  retention = worker.get(DemoRetention)
  drops = worker.get(DropsRepository)
  return () => worker.close()
})

interface PastDrop {
  id: number
  payment: string
  accounts: string[]
}

async function aPastDrop(approach: Approach, { demo, settledDaysAgo }: { demo: boolean; settledDaysAgo: number | null }): Promise<PastDrop> {
  const id = await drops.create(aDrop({ approach, stock: 3 }))
  await db.pool.query(
    `UPDATE drops SET demo = $2,
       status = CASE WHEN $3::int IS NULL THEN status ELSE 'settled' END,
       ended_at = now() - make_interval(days => $3), settled_at = now() - make_interval(days => $3)
     WHERE id = $1`,
    [id, demo, settledDaysAgo],
  )
  const buyer = await insertAccount(db.pool)
  const confirmed = await insertReservation(db.pool, {
    dropId: id,
    accountId: buyer,
    status: 'confirmed',
    confirmedAfter: '1 second',
    slot: approach === 'redis' ? 1 : null,
  })
  await insertReservation(db.pool, { dropId: id, status: 'expired' })
  const requests = approach === 'queue' ? await insertRequests(db.pool, id, 2) : []
  return { id, payment: await insertPendingPayment(db.pool, confirmed), accounts: [buyer, ...requests.map(({ accountId }) => accountId)] }
}

async function rowsLeft({ id, payment, accounts }: PastDrop) {
  const count = async (sql: string, value: unknown) => Number((await db.pool.query<{ count: string }>(sql, [value])).rows[0]?.count)
  return {
    drop: await count('SELECT count(*) FROM drops WHERE id = $1', id),
    stock: await count('SELECT count(*) FROM drop_stock WHERE drop_id = $1', id),
    slots: await count('SELECT count(*) FROM drop_slots WHERE drop_id = $1', id),
    reservations: await count('SELECT count(*) FROM reservations WHERE drop_id = $1', id),
    requests: await count('SELECT count(*) FROM purchase_requests WHERE drop_id = $1', id),
    payment: await count('SELECT count(*) FROM payments WHERE id = $1', payment),
    accounts: await count('SELECT count(*) FROM accounts WHERE id = ANY($1::uuid[])', accounts),
  }
}

describe('the demo retention', () => {
  it(`forgets a demo drop settled over ${String(keptForDays)} days ago with every row it left, and keeps its buyers' accounts`, async () => {
    const redis = await aPastDrop('redis', { demo: true, settledDaysAgo: keptForDays + 1 })
    const queue = await aPastDrop('queue', { demo: true, settledDaysAgo: keptForDays + 1 })

    await retention.tick()

    expect(await rowsLeft(redis)).toEqual({ drop: 0, stock: 0, slots: 0, reservations: 0, requests: 0, payment: 0, accounts: 1 })
    expect(await rowsLeft(queue)).toEqual({ drop: 0, stock: 0, slots: 0, reservations: 0, requests: 0, payment: 0, accounts: 3 })
  })

  it('keeps a demo drop settled more recently, a lab drop however long ago it settled, and a demo drop that has not settled', async () => {
    const kept = [
      await aPastDrop('update', { demo: true, settledDaysAgo: keptForDays - 1 }),
      await aPastDrop('redis', { demo: false, settledDaysAgo: keptForDays * 12 }),
      await aPastDrop('queue', { demo: true, settledDaysAgo: null }),
    ]
    const before = await Promise.all(kept.map(rowsLeft))

    await retention.tick()

    expect(await Promise.all(kept.map(rowsLeft))).toEqual(before)
  })
})
