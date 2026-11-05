import { Injectable } from '@nestjs/common'
import type { ReservationStatus } from '@szechuan/contracts'
import { Database } from '../database/database.ts'
import { type Reservation, toReservation } from '../reservations/reservations.repository.ts'

export type Decision = { status: 'pending' } | { status: 'sold_out' } | { status: 'reserved'; reservation: Reservation }

export interface QueuedRequest {
  id: number
  dropId: number
  decision: Decision
}

interface RequestRow {
  id: string
  drop_id: string
  status: 'pending' | 'reserved' | 'sold_out'
  reservation_id: string | null
  idempotency_key: string | null
  reservation_status: ReservationStatus | null
  expires_at: Date | null
  confirmed_at: Date | null
}

const selectRequests = `SELECT p.id, p.drop_id, p.status, r.id AS reservation_id, r.idempotency_key, r.status AS reservation_status, r.expires_at, r.confirmed_at
  FROM purchase_requests p LEFT JOIN reservations r ON r.id = p.reservation_id`

function toQueuedRequest(row: RequestRow): QueuedRequest {
  return { id: Number(row.id), dropId: Number(row.drop_id), decision: decisionOf(row) }
}

function decisionOf(row: RequestRow): Decision {
  if (row.status !== 'reserved') return { status: row.status }
  const { reservation_id: id, idempotency_key, reservation_status: status, expires_at, confirmed_at } = row
  if (id === null || idempotency_key === null || status === null || expires_at === null) {
    throw new Error(`purchase request ${row.id} is reserved but names no reservation`)
  }
  return { status: 'reserved', reservation: toReservation({ id, idempotency_key, status, expires_at, confirmed_at }) }
}

@Injectable()
export class PurchaseRequestsRepository {
  constructor(private readonly db: Database) {}

  async enqueue(dropId: number, accountId: string, idempotencyKey: string): Promise<{ request: QueuedRequest; created: boolean }> {
    const { rows } = await this.db.pool.query<{ id: string }>(
      `INSERT INTO purchase_requests (drop_id, account_id, idempotency_key, status) VALUES ($1, $2, $3, 'pending')
       ON CONFLICT (drop_id, account_id) DO NOTHING
       RETURNING id`,
      [dropId, accountId, idempotencyKey],
    )
    const inserted = rows[0]
    if (inserted) return { request: { id: Number(inserted.id), dropId, decision: { status: 'pending' } }, created: true }
    const existing = await this.findForAccount(dropId, accountId)
    if (!existing) throw new Error(`account ${accountId}'s request for drop ${String(dropId)} conflicted with one that can't be found`)
    return { request: existing, created: false }
  }

  async find(id: number, accountId: string): Promise<QueuedRequest | undefined> {
    const { rows } = await this.db.pool.query<RequestRow>(`${selectRequests} WHERE p.id = $1 AND p.account_id = $2`, [id, accountId])
    const row = rows[0]
    return row && toQueuedRequest(row)
  }

  async decided(ids: readonly number[]): Promise<QueuedRequest[]> {
    const { rows } = await this.db.pool.query<RequestRow>(`${selectRequests} WHERE p.id = ANY($1::bigint[]) AND p.status <> 'pending'`, [ids])
    return rows.map(toQueuedRequest)
  }

  private async findForAccount(dropId: number, accountId: string): Promise<QueuedRequest | undefined> {
    const { rows } = await this.db.pool.query<RequestRow>(`${selectRequests} WHERE p.drop_id = $1 AND p.account_id = $2`, [dropId, accountId])
    const row = rows[0]
    return row && toQueuedRequest(row)
  }
}
