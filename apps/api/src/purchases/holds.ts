import type pg from 'pg'
import { type Reservation, type ReservationRow, toReservation } from '../reservations/reservations.repository.ts'
import type { Purchase } from './purchase-gate.ts'

export async function insertHeld(client: pg.PoolClient, { drop, accountId, idempotencyKey, reservationId }: Purchase): Promise<Reservation> {
  const { rows } = await client.query<ReservationRow>(
    `INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
     VALUES ($1, $2, $3, $4, 'held', clock_timestamp() + make_interval(secs => $5))
     RETURNING id, idempotency_key, status, expires_at, confirmed_at`,
    [reservationId, drop.id, accountId, idempotencyKey, drop.holdSeconds],
  )
  const row = rows[0]
  if (!row) throw new Error('inserting a reservation returned no row')
  return toReservation(row)
}
