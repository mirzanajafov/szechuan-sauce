import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import type { SessionClaims } from '../../src/sessions/session-tokens.ts'

export interface ReservationFixture {
  dropId: number
  status?: 'held' | 'confirmed' | 'expired' | 'cancelled'
  slot?: number | null
  accountId?: string
  confirmedAfter?: string | null
}

export async function insertBuyers(pool: pg.Pool, count: number): Promise<SessionClaims[]> {
  const { rows } = await pool.query<{ session_id: string; account_id: string }>(
    `WITH accounts AS (INSERT INTO accounts (id) SELECT gen_random_uuid() FROM generate_series(1, $1) RETURNING id)
     INSERT INTO sessions (id, account_id) SELECT gen_random_uuid(), id FROM accounts RETURNING id AS session_id, account_id`,
    [count],
  )
  return rows.map((row) => ({ sessionId: row.session_id, accountId: row.account_id }))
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
     VALUES ($1, $2, $3, 'key-0001', $4, $5, now() + interval '10 seconds', now() + $6::interval,
       CASE WHEN $4::reservation_status IN ('expired', 'cancelled') THEN now() END)`,
    [
      id,
      fixture.dropId,
      fixture.accountId ?? (await insertAccount(connection)),
      fixture.status ?? 'held',
      fixture.slot ?? null,
      fixture.confirmedAfter ?? null,
    ],
  )
  return id
}
