import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { beforeAll, describe, expect, it } from 'vitest'
import { DemoDropsRepository } from '../src/demo/demo-drops.repository.ts'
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
let tablesWithDropId: string[]

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  const { rows } = await db.pool.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'drop_id' ORDER BY table_name",
  )
  tablesWithDropId = rows.map((row) => row.table_name)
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

const longAgo = { demo: true, settledDaysAgo: keptForDays + 1 }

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

async function countOf(sql: string, value: unknown): Promise<number> {
  return Number((await db.pool.query<{ count: string }>(sql, [value])).rows[0]?.count)
}

async function rowsLeft({ id, payment, accounts }: PastDrop): Promise<Record<string, number>> {
  const byTable = await Promise.all(
    tablesWithDropId.map(async (table) => [table, await countOf(`SELECT count(*) FROM ${table} WHERE drop_id = $1`, id)] as const),
  )
  return {
    drops: await countOf('SELECT count(*) FROM drops WHERE id = $1', id),
    ...Object.fromEntries(byTable),
    payment: await countOf('SELECT count(*) FROM payments WHERE id = $1', payment),
    accounts: await countOf('SELECT count(*) FROM accounts WHERE id = ANY($1::uuid[])', accounts),
  }
}

function nothingButAccounts(accounts: number): Record<string, number> {
  return { drops: 0, ...Object.fromEntries(tablesWithDropId.map((table) => [table, 0])), payment: 0, accounts }
}

describe('the demo retention', () => {
  it(`forgets a demo drop settled over ${String(keptForDays)} days ago with its row in every table that has a drop_id, and keeps its buyers' accounts`, async () => {
    const redis = await aPastDrop('redis', longAgo)
    const queue = await aPastDrop('queue', longAgo)

    await retention.tick()

    expect(tablesWithDropId).toEqual(expect.arrayContaining(['drop_slots', 'drop_stock', 'purchase_requests', 'reservations']))
    expect(await rowsLeft(redis)).toEqual(nothingButAccounts(1))
    expect(await rowsLeft(queue)).toEqual(nothingButAccounts(3))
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

  it('forgets at most as many drops as asked, oldest first, and leaves the rest to the next tick', async () => {
    const [oldest, older, newest] = [await aPastDrop('update', longAgo), await aPastDrop('update', longAgo), await aPastDrop('update', longAgo)]
    const demoDrops = worker.get(DemoDropsRepository)

    expect(await demoDrops.forgetSettled(keptForDays, 2)).toBe(2)
    expect([(await rowsLeft(oldest)).drops, (await rowsLeft(older)).drops, (await rowsLeft(newest)).drops]).toEqual([0, 0, 1])

    expect(await demoDrops.forgetSettled(keptForDays, 2)).toBe(1)
    expect((await rowsLeft(newest)).drops).toBe(0)
  })

  it('skips a drop whose row another transaction holds, and forgets it on a later tick', async () => {
    const locked = await aPastDrop('update', longAgo)
    const free = await aPastDrop('update', longAgo)
    const holder = await db.pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM drops WHERE id = $1 FOR UPDATE', [locked.id])

      await retention.tick()

      expect([(await rowsLeft(locked)).drops, (await rowsLeft(free)).drops]).toEqual([1, 0])
    } finally {
      await holder.query('COMMIT')
      holder.release()
    }

    await retention.tick()

    expect(await rowsLeft(locked)).toEqual(nothingButAccounts(1))
  })
})
