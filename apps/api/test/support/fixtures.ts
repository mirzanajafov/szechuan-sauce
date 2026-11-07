import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { databaseNow } from '../../src/database/database.ts'
import type { Releases } from '../../src/reservations/releases.ts'
import type { SessionClaims } from '../../src/sessions/session-tokens.ts'

export interface ReservationFixture {
  dropId: number
  status?: 'held' | 'confirmed' | 'expired' | 'cancelled'
  slot?: number | null
  accountId?: string
  confirmedAfter?: string | null
  expiresIn?: string
}

export async function insertBuyers(pool: pg.Pool, count: number): Promise<SessionClaims[]> {
  const { rows } = await pool.query<{ session_id: string; account_id: string }>(
    `WITH accounts AS (INSERT INTO accounts (id) SELECT gen_random_uuid() FROM generate_series(1, $1) RETURNING id)
     INSERT INTO sessions (id, account_id) SELECT gen_random_uuid(), id FROM accounts RETURNING id AS session_id, account_id`,
    [count],
  )
  return rows.map((row) => ({ sessionId: row.session_id, accountId: row.account_id }))
}

export async function aBuyer(pool: pg.Pool): Promise<SessionClaims> {
  const [buyer] = await insertBuyers(pool, 1)
  if (!buyer) throw new Error('inserting a buyer returned no session')
  return buyer
}

export interface Hold {
  id: string
  expiresAt: Date
}

export async function insertHold(pool: pg.Pool, dropId: number, accountId: string, expiresInMs: number): Promise<Hold> {
  const {
    rows: [hold],
  } = await pool.query<{ id: string; expires_at: Date }>(
    `WITH counted AS (
       UPDATE drop_stock SET available = available - 1 WHERE drop_id = $1 AND available > 0 RETURNING drop_id, NULL::int AS slot
     ), slotted AS (
       SELECT id AS drop_id, (SELECT count(*)::int + 1 FROM reservations WHERE drop_id = $1) AS slot FROM drops WHERE id = $1 AND approach = 'redis'
     )
     INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, slot, expires_at)
     SELECT gen_random_uuid(), drop_id, $2, 'key-0001', 'held', slot, clock_timestamp() + make_interval(secs => $3::float / 1000)
     FROM (SELECT * FROM counted UNION ALL SELECT * FROM slotted) taken
     RETURNING id, expires_at`,
    [dropId, accountId, expiresInMs],
  )
  if (!hold) throw new Error(`drop ${String(dropId)} has nothing left to hold`)
  return { id: hold.id, expiresAt: hold.expires_at }
}

export async function insertOrderPastItsHold(pool: pg.Pool, dropId: number): Promise<void> {
  const order = await insertHold(pool, dropId, (await aBuyer(pool)).accountId, 60_000)
  const paymentId = randomUUID()
  await pool.query(
    `WITH c AS (SELECT clock_timestamp() - interval '1 second' AS deadline), confirmed AS (
       UPDATE reservations r SET status = 'confirmed', expires_at = c.deadline, created_at = c.deadline - make_interval(secs => d.hold_seconds),
         confirmed_at = c.deadline - make_interval(secs => d.hold_seconds / 2.0)
       FROM drops d CROSS JOIN c
       WHERE r.id = $1 AND d.id = r.drop_id
       RETURNING r.id, r.created_at, r.confirmed_at
     )
     INSERT INTO payments (id, reservation_id, idempotency_key, status, created_at, decided_at)
     SELECT $2, id, $3, 'succeeded', created_at, confirmed_at FROM confirmed`,
    [order.id, paymentId, `pay-${paymentId}`],
  )
}

export interface InsertedRequest {
  id: number
  accountId: string
}

export async function insertRequests(connection: pg.Pool | pg.ClientBase, dropId: number, count: number): Promise<InsertedRequest[]> {
  const { rows } = await connection.query<{ id: string; account_id: string }>(
    `WITH accounts AS (INSERT INTO accounts (id) SELECT gen_random_uuid() FROM generate_series(1, $2) RETURNING id)
     INSERT INTO purchase_requests (drop_id, account_id, idempotency_key, status)
     SELECT $1, id, 'key-0001', 'pending' FROM accounts
     RETURNING id, account_id`,
    [dropId, count],
  )
  return rows.map((row) => ({ id: Number(row.id), accountId: row.account_id })).sort((a, b) => a.id - b.id)
}

export async function expireHolds(pool: pg.Pool, releases: Releases, dropId: number): Promise<void> {
  const { rowCount } = await pool.query("UPDATE reservations SET expires_at = clock_timestamp() - interval '1 second' WHERE drop_id = $1 AND status = 'held'", [
    dropId,
  ])
  await releases.expireDue(dropId, rowCount ?? 0)
}

export async function requestStatuses(pool: pg.Pool, dropId: number): Promise<string[]> {
  const { rows } = await pool.query<{ status: string }>('SELECT status FROM purchase_requests WHERE drop_id = $1 ORDER BY id', [dropId])
  return rows.map((row) => row.status)
}

export async function insertPendingPayment(pool: pg.Pool, reservationId: string, createdAgoMs = 0): Promise<string> {
  const id = randomUUID()
  await pool.query(
    "INSERT INTO payments (id, reservation_id, idempotency_key, status, created_at) VALUES ($1, $2, $3, 'pending', clock_timestamp() - make_interval(secs => $4::float / 1000))",
    [id, reservationId, `pay-${id}`, createdAgoMs],
  )
  return id
}

export interface Deadlines {
  earliest: number
  latest: number
}

export async function deadlinesAround<T>(pool: pg.Pool, holdSeconds: number, act: () => Promise<T>): Promise<[T, Deadlines]> {
  const before = await databaseNow(pool)
  const result = await act()
  const after = await databaseNow(pool)
  return [result, { earliest: before.getTime() + holdSeconds * 1000, latest: after.getTime() + holdSeconds * 1000 }]
}

export async function statusCounts(pool: pg.Pool, dropId: number): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ status: string; count: number }>(
    'SELECT status, count(*)::int AS count FROM reservations WHERE drop_id = $1 GROUP BY status',
    [dropId],
  )
  return Object.fromEntries(rows.map((row) => [row.status, row.count]))
}

export async function availableIn(pool: pg.Pool, dropId: number): Promise<number> {
  const {
    rows: [stock],
  } = await pool.query<{ available: number }>('SELECT available FROM drop_stock WHERE drop_id = $1', [dropId])
  if (!stock) throw new Error(`drop ${String(dropId)} has no stock row`)
  return stock.available
}

export async function insertAccount(connection: pg.Pool | pg.PoolClient): Promise<string> {
  const id = randomUUID()
  await connection.query('INSERT INTO accounts (id) VALUES ($1)', [id])
  return id
}

export async function insertReservation(connection: pg.Pool | pg.PoolClient, fixture: ReservationFixture): Promise<string> {
  const id = randomUUID()
  await connection.query(
    `INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, slot, expires_at, confirmed_at, released_at)
     VALUES ($1, $2, $3, 'key-0001', $4, $5, now() + $6::interval, now() + $7::interval,
       CASE WHEN $4::reservation_status IN ('expired', 'cancelled') THEN now() END)`,
    [
      id,
      fixture.dropId,
      fixture.accountId ?? (await insertAccount(connection)),
      fixture.status ?? 'held',
      fixture.slot ?? null,
      fixture.expiresIn ?? (fixture.status === 'expired' ? '-10 seconds' : '10 seconds'),
      fixture.confirmedAfter ?? null,
    ],
  )
  return id
}
