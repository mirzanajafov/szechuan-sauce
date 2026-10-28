import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runPrisma } from '../prisma/cli.ts'
import { createTestDatabase, databaseUrl, type TestDatabase, uniqueDatabaseName, withAdmin } from './support/database.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
})

afterAll(async () => {
  await db.drop()
})

async function newDrop(stock = 3, approach = 'redis'): Promise<string> {
  const { rows } = await db.pool.query<{ id: string }>(
    `WITH created AS (
       INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds)
       VALUES ('constraints', $1, $2, false, now(), now(), now() + interval '2 minutes', 10)
       RETURNING id, stock
     ), slots AS (INSERT INTO drop_slots (drop_id, slot) SELECT id, generate_series(1, stock) FROM created)
     SELECT id FROM created`,
    [stock, approach],
  )
  const [created] = rows
  if (!created) throw new Error('inserting a drop returned no id')
  return created.id
}

async function newAccount(): Promise<string> {
  const id = randomUUID()
  await db.pool.query('INSERT INTO accounts (id) VALUES ($1)', [id])
  return id
}

async function hold(dropId: string, slot: number | null, status = 'held', confirmedAfter: string | null = null): Promise<string> {
  const id = randomUUID()
  await db.pool.query(
    `INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, slot, expires_at, confirmed_at)
     VALUES ($1, $2, $3, 'key-0001', $4, $5, now() + interval '10 seconds', now() + $6::interval)`,
    [id, dropId, await newAccount(), status, slot, confirmedAfter],
  )
  return id
}

describe('the schema', () => {
  it('is exactly what the migrations produce', async () => {
    const shadow = uniqueDatabaseName('szechuan_shadow')
    await withAdmin((admin) => admin.query(`CREATE DATABASE ${shadow}`))
    try {
      expect(() =>
        runPrisma(['migrate', 'diff', '--from-migrations', 'prisma/migrations', '--to-schema', 'prisma/schema.prisma', '--exit-code'], {
          SHADOW_DATABASE_URL: databaseUrl(shadow),
        }),
      ).not.toThrow()
    } finally {
      await withAdmin((admin) => admin.query(`DROP DATABASE ${shadow} WITH (FORCE)`))
    }
  })

  it('holds every constraint written by hand, which Prisma can neither state nor see', async () => {
    const { rows } = await db.pool.query<{ name: string; definition: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE contype = 'c' AND conrelid <> 0 ORDER BY conname`,
    )

    expect(rows).toEqual([
      { name: 'drop_stock_available_not_negative', definition: 'CHECK ((available >= 0))' },
      { name: 'drops_stock_positive', definition: 'CHECK ((stock > 0))' },
      { name: 'reservations_confirmed_before_expiry', definition: 'CHECK (((confirmed_at IS NULL) OR (confirmed_at < expires_at)))' },
    ])
  })

  it('holds the partial unique indexes and the slot foreign key that carry I1 and the payment rule', async () => {
    const { rows } = await db.pool.query<{ name: string; definition: string }>(
      `SELECT indexname AS name, indexdef AS definition FROM pg_indexes
       WHERE indexname IN ('reservations_one_holder_per_slot', 'reservations_one_per_account', 'payments_one_live_per_reservation')
       UNION ALL
       SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'reservations_drop_id_slot_fkey'
       ORDER BY name`,
    )

    expect(rows).toEqual([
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
  it('refuse a slot held by two live reservations', async () => {
    const drop = await newDrop()
    await hold(drop, 1)

    await expect(hold(drop, 1)).rejects.toThrow(/reservations_one_holder_per_slot/)
    await expect(hold(drop, 1, 'confirmed', '1 second')).rejects.toThrow(/reservations_one_holder_per_slot/)
  })

  it('let a released slot be held again', async () => {
    const drop = await newDrop()
    await hold(drop, 2, 'expired')
    await hold(drop, 2, 'cancelled')

    await expect(hold(drop, 2)).resolves.toBeTypeOf('string')
  })

  it('refuse a slot outside 1 to N', async () => {
    const drop = await newDrop(3)

    await expect(hold(drop, 4)).rejects.toThrow(/reservations_drop_id_slot_fkey/)
    await expect(hold(drop, 0)).rejects.toThrow(/reservations_drop_id_slot_fkey/)
  })

  it('refuse a second reservation for one account in one drop', async () => {
    const drop = await newDrop()
    const account = await newAccount()
    const insert = (slot: number) =>
      db.pool.query(
        `INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, slot, expires_at)
         VALUES ($1, $2, $3, 'key-0001', 'held', $4, now() + interval '10 seconds')`,
        [randomUUID(), drop, account, slot],
      )
    await insert(1)

    await expect(insert(2)).rejects.toThrow(/reservations_one_per_account/)
  })

  it('refuse a confirmation at or after the deadline', async () => {
    const drop = await newDrop()

    await expect(hold(drop, 3, 'confirmed', '10 seconds')).rejects.toThrow(/reservations_confirmed_before_expiry/)
  })

  it('refuse a negative counter', async () => {
    const drop = await newDrop(3, 'update')
    await db.pool.query('INSERT INTO drop_stock (drop_id, available) VALUES ($1, 0)', [drop])

    await expect(db.pool.query('UPDATE drop_stock SET available = available - 1 WHERE drop_id = $1', [drop])).rejects.toThrow(
      /drop_stock_available_not_negative/,
    )
  })

  it('refuse a second payment in flight or succeeded for one hold, and allow a retry after a failure', async () => {
    const reservation = await hold(await newDrop(), 1)
    const pay = (key: string, status: string) =>
      db.pool.query('INSERT INTO payments (id, reservation_id, idempotency_key, status) VALUES ($1, $2, $3, $4)', [randomUUID(), reservation, key, status])
    await pay('pay-0001', 'failed')
    await pay('pay-0002', 'pending')

    await expect(pay('pay-0003', 'succeeded')).rejects.toThrow(/payments_one_live_per_reservation/)
    await expect(pay('pay-0002', 'failed')).rejects.toThrow(/payments_one_per_key/)
  })
})
