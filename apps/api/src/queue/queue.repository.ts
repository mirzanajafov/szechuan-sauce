import { Injectable } from '@nestjs/common'
import type pg from 'pg'

const readAhead = 1000

export const requestsDecided = 'requests_decided'

export interface Batch {
  decided: string[]
  highestRead: number | undefined
  more: boolean
}

interface Timing {
  early: boolean
  over: boolean
  holdSeconds: number
  decidedAt: string
}

@Injectable()
export class QueueRepository {
  async highestPending(client: pg.ClientBase, dropId: number): Promise<number | undefined> {
    const { rows } = await client.query<{ highest: string | null }>(
      "SELECT max(id) AS highest FROM purchase_requests WHERE drop_id = $1 AND status = 'pending'",
      [dropId],
    )
    const highest = rows[0]?.highest
    return highest === null || highest === undefined ? undefined : Number(highest)
  }

  async decideBatch(client: pg.ClientBase, dropId: number): Promise<Batch> {
    await client.query('BEGIN')
    try {
      const batch = await this.decide(client, dropId)
      await client.query('COMMIT')
      return batch
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    }
  }

  private async decide(client: pg.ClientBase, dropId: number): Promise<Batch> {
    const {
      rows: [stock],
    } = await client.query<{ available: number; sold_out_from: string | null }>(
      'SELECT available, sold_out_from FROM drop_stock WHERE drop_id = $1 FOR UPDATE',
      [dropId],
    )
    if (!stock) throw new Error(`drop ${String(dropId)} has no counter row`)
    const line = this.line(stock.sold_out_from)
    const belowLine = (ids: readonly number[]) => {
      const first = ids.findIndex((id) => id >= line)
      return first === -1 ? ids.length : first
    }
    let pending = await this.pending(client, dropId, stock.available + readAhead)
    let more = pending.length === stock.available + readAhead
    let waiting = 0
    if (belowLine(pending) > stock.available) {
      waiting = (await this.liveHolds(client, dropId)) + stock.available
      const last = pending.at(-1)
      if (more && waiting > 0 && last !== undefined) {
        const further = await this.pending(client, dropId, waiting, last)
        pending = [...pending, ...further]
        more = further.length === waiting
      }
    }
    const timing = await this.timing(client, dropId)
    if (timing.early) return { decided: [], highestRead: undefined, more: false }
    const [available, keptWaiting] = timing.over ? [0, 0] : [stock.available, waiting]
    const open = belowLine(pending)
    const toReserve = pending.slice(0, Math.min(available, open))
    const toSellOut = pending.slice(Math.min(available + keptWaiting, open))
    const reserved = await this.reserve(client, dropId, toReserve, timing.decidedAt, timing.holdSeconds)
    const soldOut = await this.sellOut(client, dropId, toSellOut, timing.decidedAt)
    const [lowestSoldOut] = toSellOut
    if (reserved.length > 0 || (lowestSoldOut !== undefined && lowestSoldOut < line)) {
      await client.query(
        'UPDATE drop_stock SET available = available - $2, sold_out_from = LEAST(sold_out_from, $3), version = version + 1 WHERE drop_id = $1',
        [dropId, reserved.length, lowestSoldOut ?? null],
      )
    }
    const decided = [...reserved, ...soldOut]
    if (decided.length > 0) await client.query('SELECT pg_notify($1, $2)', [requestsDecided, String(dropId)])
    return { decided, highestRead: pending.at(-1), more }
  }

  protected line(soldOutFrom: string | null): number {
    return soldOutFrom === null ? Infinity : Number(soldOutFrom)
  }

  private async timing(client: pg.ClientBase, dropId: number): Promise<Timing> {
    const {
      rows: [timing],
    } = await client.query<{ early: boolean; over: boolean; hold_seconds: number; decided_at: string }>(
      `WITH c AS (SELECT clock_timestamp() AS now)
       SELECT c.now < d.starts_at AS early, (c.now >= d.ends_at OR d.ended_at IS NOT NULL) AS over, d.hold_seconds,
         to_char(c.now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS decided_at
       FROM drops d CROSS JOIN c
       WHERE d.id = $1`,
      [dropId],
    )
    if (!timing) throw new Error(`drop ${String(dropId)} disappeared while its batch held the counter row`)
    return { early: timing.early, over: timing.over, holdSeconds: timing.hold_seconds, decidedAt: timing.decided_at }
  }

  private async pending(client: pg.ClientBase, dropId: number, limit: number, after = 0): Promise<number[]> {
    const { rows } = await client.query<{ id: string }>(
      "SELECT id FROM purchase_requests WHERE drop_id = $1 AND status = 'pending' AND id > $3 ORDER BY id LIMIT $2",
      [dropId, limit, after],
    )
    return rows.map((row) => Number(row.id))
  }

  private async liveHolds(client: pg.ClientBase, dropId: number): Promise<number> {
    const { rows } = await client.query<{ live: number }>("SELECT count(*)::int AS live FROM reservations WHERE drop_id = $1 AND status = 'held'", [dropId])
    return rows[0]?.live ?? 0
  }

  protected async reserve(client: pg.ClientBase, dropId: number, requests: readonly number[], decidedAt: string, holdSeconds: number): Promise<string[]> {
    if (requests.length === 0) return []
    const { rows } = await client.query<{ account_id: string }>(
      `WITH chosen AS (
         UPDATE purchase_requests SET status = 'reserved', reservation_id = gen_random_uuid(), decided_at = $3::timestamptz
         WHERE drop_id = $1 AND id = ANY($2::bigint[]) AND status = 'pending'
         RETURNING account_id, idempotency_key, reservation_id
       )
       INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
       SELECT reservation_id, $1, account_id, idempotency_key, 'held', $3::timestamptz + make_interval(secs => $4::int)
       FROM chosen
       RETURNING account_id`,
      [dropId, requests, decidedAt, holdSeconds],
    )
    return rows.map((row) => row.account_id)
  }

  private async sellOut(client: pg.ClientBase, dropId: number, requests: readonly number[], decidedAt: string): Promise<string[]> {
    if (requests.length === 0) return []
    const { rows } = await client.query<{ account_id: string }>(
      "UPDATE purchase_requests SET status = 'sold_out', decided_at = $3::timestamptz WHERE drop_id = $1 AND id = ANY($2::bigint[]) AND status = 'pending' RETURNING account_id",
      [dropId, requests, decidedAt],
    )
    return rows.map((row) => row.account_id)
  }
}
