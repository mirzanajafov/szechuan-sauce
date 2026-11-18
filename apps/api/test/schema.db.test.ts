import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, databaseUrl, dropDatabase, migrationsDiff, testAdminUrl, testDatabaseName } from '@szechuan/db'
import { Database } from '../src/database/database.ts'
import type { Approach, DropStatus } from '../src/drops/drop-status.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { aDrop } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertAccount, insertReservation } from './support/fixtures.ts'

let db: TestDatabase
let database: Database
let drops: DropsRepository

beforeAll(async () => {
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(() => {
  database = new Database({ url: db.url, poolSize: 2, statementTimeoutMs: 10_000 })
  drops = new DropsRepository(database)
  return () => database.onApplicationShutdown()
})

describe('the schema', () => {
  it('is exactly what the migrations produce', async () => {
    const shadow = testDatabaseName('szechuan_shadow')
    await createDatabase(testAdminUrl, shadow)
    try {
      expect(migrationsDiff(databaseUrl(testAdminUrl, shadow))).toContain('No difference detected.')
    } finally {
      await dropDatabase(testAdminUrl, shadow)
    }
  })

  it('names the same approaches and drop statuses as the code', async () => {
    const approaches = { naive: true, update: true, for_update: true, optimistic: true, redis: true, queue: true } satisfies Record<Approach, true>
    const statuses = { scheduled: true, open: true, selling: true, sold_out: true, ended: true, settled: true } satisfies Record<DropStatus, true>
    const { rows } = await db.pool.query<{ type: string; labels: string[] }>(
      `SELECT t.typname AS type, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
       FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname IN ('approach', 'drop_status') GROUP BY t.typname ORDER BY t.typname`,
    )

    expect(rows).toEqual([
      { type: 'approach', labels: Object.keys(approaches) },
      { type: 'drop_status', labels: Object.keys(statuses) },
    ])
  })

  it('holds every constraint written by hand, which Prisma can neither state nor see', async () => {
    const { rows } = await db.pool.query<{ name: string; definition: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE contype = 'c' AND conrelid <> 0 ORDER BY conname`,
    )

    expect(rows).toEqual([
      { name: 'drop_stock_available_not_negative', definition: 'CHECK ((available >= 0))' },
      {
        name: 'drops_admission_rate_with_room',
        definition: 'CHECK (((room AND (admission_rate IS NOT NULL) AND (admission_rate > 0)) OR ((NOT room) AND (admission_rate IS NULL))))',
      },
      { name: 'drops_hold_positive', definition: 'CHECK ((hold_seconds > 0))' },
      { name: 'drops_stock_positive', definition: 'CHECK ((stock > 0))' },
      { name: 'drops_timeline', definition: 'CHECK (((opens_at <= starts_at) AND (starts_at < ends_at)))' },
      { name: 'purchase_requests_decided_unless_pending', definition: "CHECK (((status = 'pending'::purchase_request_status) = (decided_at IS NULL)))" },
      {
        name: 'purchase_requests_reserved_with_reservation',
        definition: "CHECK (((status = 'reserved'::purchase_request_status) = (reservation_id IS NOT NULL)))",
      },
      {
        name: 'reservations_cancelled_before_expiry',
        definition: "CHECK (((status <> 'cancelled'::reservation_status) OR (released_at < expires_at)))",
      },
      {
        name: 'reservations_confirmed_before_expiry',
        definition:
          "CHECK ((((status = 'confirmed'::reservation_status) = (confirmed_at IS NOT NULL)) AND ((confirmed_at IS NULL) OR (confirmed_at < expires_at))))",
      },
      {
        name: 'reservations_expired_at_or_after_expiry',
        definition: "CHECK (((status <> 'expired'::reservation_status) OR (released_at >= expires_at)))",
      },
      {
        name: 'reservations_released_when_ended',
        definition: "CHECK (((status = ANY (ARRAY['expired'::reservation_status, 'cancelled'::reservation_status])) = (released_at IS NOT NULL)))",
      },
    ])
  })

  it('holds the partial unique indexes and the slot foreign key that carry I1, the payment rule and one demo drop at a time', async () => {
    const { rows } = await db.pool.query<{ name: string; definition: string }>(
      `SELECT indexname AS name, indexdef AS definition FROM pg_indexes
       WHERE indexname IN ('reservations_one_holder_per_slot', 'reservations_one_per_account', 'payments_one_live_per_reservation', 'drops_one_live_demo')
       UNION ALL
       SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'reservations_drop_id_slot_fkey'
       ORDER BY name`,
    )

    expect(rows).toEqual([
      {
        name: 'drops_one_live_demo',
        definition: "CREATE UNIQUE INDEX drops_one_live_demo ON public.drops USING btree (demo) WHERE (demo AND (status <> 'settled'::drop_status))",
      },
      {
        name: 'payments_one_live_per_reservation',
        definition:
          "CREATE UNIQUE INDEX payments_one_live_per_reservation ON public.payments USING btree (reservation_id) WHERE (status = ANY (ARRAY['pending'::payment_status, 'succeeded'::payment_status]))",
      },
      {
        name: 'reservations_drop_id_slot_fkey',
        definition: 'FOREIGN KEY (drop_id, slot) REFERENCES drop_slots(drop_id, slot) ON UPDATE CASCADE ON DELETE RESTRICT',
      },
      {
        name: 'reservations_one_holder_per_slot',
        definition:
          "CREATE UNIQUE INDEX reservations_one_holder_per_slot ON public.reservations USING btree (drop_id, slot) WHERE (status = ANY (ARRAY['held'::reservation_status, 'confirmed'::reservation_status]))",
      },
      {
        name: 'reservations_one_per_account',
        definition: 'CREATE UNIQUE INDEX reservations_one_per_account ON public.reservations USING btree (drop_id, account_id)',
      },
    ])
  })
})

describe('the constraints', () => {
  const redisDrop = () => drops.create(aDrop({ stock: 3, approach: 'redis' }))

  it('refuse a slot held by two live reservations', async () => {
    const dropId = await redisDrop()
    await insertReservation(db.pool, { dropId, slot: 1 })

    await expect(insertReservation(db.pool, { dropId, slot: 1 })).rejects.toThrow(/reservations_one_holder_per_slot/)
    await expect(insertReservation(db.pool, { dropId, slot: 1, status: 'confirmed', confirmedAfter: '1 second' })).rejects.toThrow(
      /reservations_one_holder_per_slot/,
    )
  })

  it('let a released slot be held again', async () => {
    const dropId = await redisDrop()
    await insertReservation(db.pool, { dropId, slot: 2, status: 'expired' })
    await insertReservation(db.pool, { dropId, slot: 2, status: 'cancelled' })

    await expect(insertReservation(db.pool, { dropId, slot: 2 })).resolves.toBeTypeOf('string')
  })

  it('refuse a slot outside 1 to N', async () => {
    const dropId = await redisDrop()

    await expect(insertReservation(db.pool, { dropId, slot: 4 })).rejects.toThrow(/reservations_drop_id_slot_fkey/)
    await expect(insertReservation(db.pool, { dropId, slot: 0 })).rejects.toThrow(/reservations_drop_id_slot_fkey/)
  })

  it('refuse a second reservation for one account in one drop', async () => {
    const dropId = await redisDrop()
    const accountId = await insertAccount(db.pool)
    await insertReservation(db.pool, { dropId, slot: 1, accountId })

    await expect(insertReservation(db.pool, { dropId, slot: 2, accountId })).rejects.toThrow(/reservations_one_per_account/)
  })

  it('refuse a confirmation at or after the deadline', async () => {
    const dropId = await redisDrop()

    await expect(insertReservation(db.pool, { dropId, slot: 3, status: 'confirmed', confirmedAfter: '10 seconds' })).rejects.toThrow(
      /reservations_confirmed_before_expiry/,
    )
  })

  it.each([
    ['a confirmed reservation without its stamp', { status: 'confirmed' as const, confirmedAfter: null }],
    ['a stamp on a reservation that is not confirmed', { status: 'held' as const, confirmedAfter: '1 second' }],
  ])('refuse %s', async (_, fixture) => {
    const dropId = await redisDrop()

    await expect(insertReservation(db.pool, { dropId, slot: 1, ...fixture })).rejects.toThrow(/reservations_confirmed_before_expiry/)
  })

  it('refuse a released reservation without its release stamp', async () => {
    const dropId = await redisDrop()
    const id = await insertReservation(db.pool, { dropId, slot: 1 })

    await expect(db.pool.query(`UPDATE reservations SET status = 'expired' WHERE id = $1`, [id])).rejects.toThrow(/reservations_released_when_ended/)
  })

  it('refuse an expiry before the deadline', async () => {
    const dropId = await redisDrop()
    const id = await insertReservation(db.pool, { dropId, slot: 1 })

    await expect(
      db.pool.query(`UPDATE reservations SET status = 'expired', released_at = expires_at - interval '1 millisecond' WHERE id = $1`, [id]),
    ).rejects.toThrow(/reservations_expired_at_or_after_expiry/)
  })

  it('refuse a cancel at or after the deadline', async () => {
    const dropId = await redisDrop()
    const id = await insertReservation(db.pool, { dropId, slot: 1 })

    await expect(db.pool.query(`UPDATE reservations SET status = 'cancelled', released_at = expires_at WHERE id = $1`, [id])).rejects.toThrow(
      /reservations_cancelled_before_expiry/,
    )
  })

  it('refuse a negative counter', async () => {
    const dropId = await drops.create(aDrop({ stock: 1 }))
    await db.pool.query('UPDATE drop_stock SET available = 0 WHERE drop_id = $1', [dropId])

    await expect(db.pool.query('UPDATE drop_stock SET available = available - 1 WHERE drop_id = $1', [dropId])).rejects.toThrow(
      /drop_stock_available_not_negative/,
    )
  })

  it.each([
    ['a timeline that ends before it starts', { endsAt: new Date(Date.now() - 60_000) }, /drops_timeline/],
    ['a room that opens after the start', { room: true, admissionRate: 100, opensAt: new Date(Date.now() + 60_000) }, /drops_timeline/],
    ['a room without an admission rate', { room: true, admissionRate: null }, /drops_admission_rate_with_room/],
    ['an admission rate without a room', { admissionRate: 100 }, /drops_admission_rate_with_room/],
    ['a hold of no time', { holdSeconds: 0 }, /drops_hold_positive/],
  ])('refuse a drop with %s', async (_, overrides, constraint) => {
    await expect(drops.create(aDrop(overrides))).rejects.toThrow(constraint)
  })

  it('refuse a second purchase request for one account in one drop', async () => {
    const dropId = await drops.create(aDrop({ approach: 'queue' }))
    const accountId = await insertAccount(db.pool)
    const request = () =>
      db.pool.query("INSERT INTO purchase_requests (drop_id, account_id, idempotency_key, status) VALUES ($1, $2, 'key-0001', 'pending')", [dropId, accountId])
    await request()

    await expect(request()).rejects.toThrow(/purchase_requests_one_per_account/)
  })

  it.each([
    ['a reserved request without its reservation', "'reserved', NULL, clock_timestamp()", /purchase_requests_reserved_with_reservation/],
    ['a reservation on a request that is not reserved', "'sold_out', gen_random_uuid(), clock_timestamp()", /purchase_requests_reserved_with_reservation/],
    ['a decided request without its stamp', "'sold_out', NULL, NULL", /purchase_requests_decided_unless_pending/],
    ['a stamp on a pending request', "'pending', NULL, clock_timestamp()", /purchase_requests_decided_unless_pending/],
  ])('refuse %s', async (_, values, constraint) => {
    const dropId = await drops.create(aDrop({ approach: 'queue' }))
    const accountId = await insertAccount(db.pool)

    await expect(
      db.pool.query(
        `INSERT INTO purchase_requests (drop_id, account_id, idempotency_key, status, reservation_id, decided_at) VALUES ($1, $2, 'key-0001', ${values})`,
        [dropId, accountId],
      ),
    ).rejects.toThrow(constraint)
  })

  it('refuse a second payment in flight or succeeded for one hold, and allow a retry after a failure', async () => {
    const reservation = await insertReservation(db.pool, { dropId: await redisDrop(), slot: 1 })
    const pay = (key: string, status: string) =>
      db.pool.query('INSERT INTO payments (id, reservation_id, idempotency_key, status) VALUES ($1, $2, $3, $4)', [randomUUID(), reservation, key, status])
    await pay('pay-0001', 'failed')
    await pay('pay-0002', 'pending')

    await expect(pay('pay-0003', 'succeeded')).rejects.toThrow(/payments_one_live_per_reservation/)
    await expect(pay('pay-0002', 'failed')).rejects.toThrow(/payments_one_per_key/)
  })
})
