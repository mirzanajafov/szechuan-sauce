import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Database, databaseNow } from '../src/database/database.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { PaymentsRepository, stalePaymentMs } from '../src/payments/payments.repository.ts'
import { QueueRepository } from '../src/queue/queue.repository.ts'
import { sweepBatch } from '../src/reservations/expiry-sweeper.ts'
import { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import { aDrop, databaseConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { aBuyer, insertBuyers, insertHold, insertPendingPayment, insertRequests, requestStatuses } from './support/fixtures.ts'

const anHourBack = '-01:00:00'
const anHourOn = '01:00:00'

let db: TestDatabase
let drops: DropsRepository

beforeAll(async () => {
  db = await createTestDatabase()
  await db.pool.query('CREATE SCHEMA stepping')
  await db.pool.query(
    `CREATE FUNCTION stepping.clock_timestamp() RETURNS timestamptz LANGUAGE plpgsql VOLATILE AS $$
     BEGIN
       IF current_setting('stepping.statement', true) IS DISTINCT FROM statement_timestamp()::text THEN
         PERFORM set_config('stepping.statement', statement_timestamp()::text, false);
         RETURN pg_catalog.clock_timestamp();
       END IF;
       RETURN pg_catalog.clock_timestamp() + current_setting('stepping.by')::interval;
     END
     $$`,
  )
  return () => db.drop()
})

beforeAll(() => {
  const database = new Database(databaseConfig(db.url, 2))
  drops = new DropsRepository(database)
  return () => database.onApplicationShutdown()
})

function steppingBy(step: string): Database {
  const url = new URL(db.url)
  url.searchParams.set('options', `-c search_path=stepping,public,pg_catalog -c stepping.by=${step}`)
  const database = new Database(databaseConfig(url.toString(), 1))
  onTestFinished(() => database.onApplicationShutdown())
  return database
}

async function expectOneRealReading(nows: readonly Date[]): Promise<void> {
  const real = (await databaseNow(db.pool)).getTime()
  expect(nows.length).toBeGreaterThanOrEqual(2)
  expect(new Set(nows.map((now) => now.getTime())).size).toBe(1)
  expect(Math.abs((nows[0]?.getTime() ?? 0) - real)).toBeLessThan(60_000)
}

async function decideWith(database: Database, dropId: number): Promise<void> {
  const client = await database.pool.connect()
  try {
    await new QueueRepository().decideBatch(client, dropId)
  } finally {
    client.release()
  }
}

describe('a statement that uses the clock, when the clock steps between two reads in the same statement', () => {
  it('steps the clock an hour between two reads in one statement, and starts every statement from the real clock', async () => {
    const stepping = steppingBy(anHourBack)
    const twoReads = async () => {
      const {
        rows: [reads],
      } = await stepping.pool.query<{ first: Date; second: Date }>('SELECT clock_timestamp() AS first, clock_timestamp() AS second')
      if (!reads) throw new Error('reading the clock twice returned no row')
      const real = await databaseNow(db.pool)
      return { stepMs: reads.second.getTime() - reads.first.getTime(), offRealMs: Math.abs(reads.first.getTime() - real.getTime()) }
    }

    for (const reads of [await twoReads(), await twoReads()]) {
      expect(reads.stepMs).toBeCloseTo(-3_600_000, -3)
      expect(reads.offRealMs).toBeLessThan(60_000)
    }
  })

  it('expires every due hold in one pass with one stamp, none of them before its deadline', async () => {
    const dropId = await drops.create(aDrop({ stock: 5 }))
    for (const { accountId } of await insertBuyers(db.pool, 3)) await insertHold(db.pool, dropId, accountId, -1000)

    await new ReservationsRepository(steppingBy(anHourBack)).expireDue(dropId, sweepBatch)

    const { rows } = await db.pool.query<{ expired: number; stamps: number; early: number }>(
      `SELECT count(*)::int AS expired, count(DISTINCT released_at)::int AS stamps, count(*) FILTER (WHERE released_at < expires_at)::int AS early
       FROM reservations WHERE drop_id = $1 AND status = 'expired'`,
      [dropId],
    )
    expect(rows[0]).toEqual({ expired: 3, stamps: 1, early: 0 })
  })

  it('records a cancel before the deadline that it was decided against', async () => {
    const dropId = await drops.create(aDrop())
    const buyer = await aBuyer(db.pool)
    const hold = await insertHold(db.pool, dropId, buyer.accountId, 60_000)

    expect(await new ReservationsRepository(steppingBy(anHourOn)).cancel(hold.id, buyer.accountId)).toMatchObject({ status: 'cancelled' })

    const { rows } = await db.pool.query<{ before: boolean }>('SELECT released_at < expires_at AS before FROM reservations WHERE id = $1', [hold.id])
    expect(rows[0]?.before).toBe(true)
  })

  it('records a confirm before the deadline that it was decided against', async () => {
    const dropId = await drops.create(aDrop())
    const buyer = await aBuyer(db.pool)
    const hold = await insertHold(db.pool, dropId, buyer.accountId, 60_000)
    const paymentId = await insertPendingPayment(db.pool, hold.id)

    expect(await new ReservationsRepository(steppingBy(anHourOn)).confirmPaid(hold.id, paymentId)).toBe('confirmed')

    const { rows } = await db.pool.query<{ before: boolean }>('SELECT confirmed_at < expires_at AS before FROM reservations WHERE id = $1', [hold.id])
    expect(rows[0]?.before).toBe(true)
  })

  it('stamps a drop that ends at its end time no earlier than that end time', async () => {
    const id = await drops.create(aDrop({ endsAt: new Date((await databaseNow(db.pool)).getTime() - 1000) }))
    await db.pool.query("UPDATE drops SET status = 'selling' WHERE id = $1", [id])

    expect(await new DropsRepository(steppingBy(anHourBack)).advance(id, 'selling', 'ended')).toBe(true)

    const { rows } = await db.pool.query<{ on_time: boolean }>('SELECT ended_at >= ends_at AS on_time FROM drops WHERE id = $1', [id])
    expect(rows[0]?.on_time).toBe(true)
  })

  it('fails a stale payment no sooner than the stale time after it was made', async () => {
    const hold = await insertHold(db.pool, await drops.create(aDrop()), (await aBuyer(db.pool)).accountId, 60_000)
    const paymentId = await insertPendingPayment(db.pool, hold.id, stalePaymentMs + 1000)

    await new PaymentsRepository(steppingBy(anHourBack)).failStale()

    const { rows } = await db.pool.query<{ status: string; late_enough: boolean }>(
      'SELECT status, decided_at >= created_at + make_interval(secs => $2::float / 1000) AS late_enough FROM payments WHERE id = $1',
      [paymentId, stalePaymentMs],
    )
    expect(rows[0]).toEqual({ status: 'failed', late_enough: true })
  })

  it("starts each queue hold's deadline at the moment its request was decided", async () => {
    const dropId = await drops.create(aDrop({ approach: 'queue', stock: 3 }))
    await insertRequests(db.pool, dropId, 3)

    await decideWith(steppingBy(anHourBack), dropId)

    const { rows } = await db.pool.query<{ reserved: number; on_the_decision: number }>(
      `SELECT count(*)::int AS reserved, count(*) FILTER (WHERE r.expires_at = p.decided_at + make_interval(secs => d.hold_seconds))::int AS on_the_decision
       FROM purchase_requests p JOIN reservations r ON r.id = p.reservation_id JOIN drops d ON d.id = p.drop_id
       WHERE p.drop_id = $1`,
      [dropId],
    )
    expect(rows[0]).toEqual({ reserved: 3, on_the_decision: 3 })
  })

  it('sells out the requests of a queue drop past its end at one moment, instead of reserving them', async () => {
    const dropId = await drops.create(aDrop({ approach: 'queue', stock: 3, endsAt: new Date((await databaseNow(db.pool)).getTime() - 1000) }))
    await insertRequests(db.pool, dropId, 2)

    await decideWith(steppingBy(anHourBack), dropId)

    const { rows } = await db.pool.query<{ status: string; stamps: number }>(
      'SELECT status, count(DISTINCT decided_at)::int AS stamps FROM purchase_requests WHERE drop_id = $1 GROUP BY status',
      [dropId],
    )
    expect(rows).toEqual([{ status: 'sold_out', stamps: 1 }])
  })

  it('stamps every request a queue batch decides with the one reading it decided on', async () => {
    const dropId = await drops.create(aDrop({ approach: 'queue', stock: 1 }))
    await insertRequests(db.pool, dropId, 3)

    await decideWith(steppingBy(anHourBack), dropId)

    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'pending', 'sold_out'])
    const { rows } = await db.pool.query<{ stamps: number }>('SELECT count(DISTINCT decided_at)::int AS stamps FROM purchase_requests WHERE drop_id = $1', [
      dropId,
    ])
    expect(rows[0]?.stamps).toBe(1)
  })

  it('finds every drop with a hold past its deadline', async () => {
    const due = [await drops.create(aDrop()), await drops.create(aDrop())]
    for (const dropId of due) await insertHold(db.pool, dropId, (await aBuyer(db.pool)).accountId, -1000)

    expect(await new ReservationsRepository(steppingBy(anHourBack)).dropsToSweep()).toEqual(expect.arrayContaining(due))
  })

  it('gives every drop the drop job looks at the one real reading of the clock', async () => {
    await drops.create(aDrop())
    await drops.create(aDrop())

    await expectOneRealReading((await new DropsRepository(steppingBy(anHourBack)).lifecycleFacts()).map(({ now }) => now))
  })

  it('gives every redis drop it keeps the one real reading of the clock', async () => {
    await drops.create(aDrop({ approach: 'redis' }))
    await drops.create(aDrop({ approach: 'redis' }))

    await expectOneRealReading((await new DropsRepository(steppingBy(anHourBack)).redisDropsToKeep()).map(({ now }) => now))
  })
})
