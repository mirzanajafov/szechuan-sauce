import { Injectable } from '@nestjs/common'
import type { DemoChoice, RateLimited } from '@szechuan/contracts'
import type pg from 'pg'
import { Database } from '../database/database.ts'
import type { Approach, DropStatus } from '../drops/drop-status.ts'
import { suppliesOfCreated } from '../drops/drops.repository.ts'

const stock = 1000
const leadSeconds = 15
const sellingSeconds = 120
const holdSeconds = 30
const startsEveryMs = 10 * 60_000

export interface DemoDropRecord extends DemoChoice {
  id: number
  stock: number
  status: DropStatus
  startsAt: Date
  endsAt: Date
}

export interface LatestDemoDrop extends DemoDropRecord {
  createdAt: Date
  coolingDownMs: number
  settledForMs: number | null
}

export type DemoInsert = { kind: 'inserted'; drop: DemoDropRecord } | { kind: 'limited'; limited: RateLimited } | { kind: 'lost' }

interface DemoDropRow {
  id: string
  approach: Approach
  room: boolean
  stock: number
  status: DropStatus
  starts_at: Date
  ends_at: Date
}

const demoDropColumns = 'id, approach, room, stock, status, starts_at, ends_at'

@Injectable()
export class DemoDropsRepository {
  constructor(private readonly db: Database) {}

  async latest(): Promise<LatestDemoDrop | undefined> {
    const { rows } = await this.db.pool.query<DemoDropRow & { created_at: Date; settled_at: Date | null; now: Date }>(
      `SELECT ${demoDropColumns}, created_at, settled_at, clock_timestamp() AS now FROM drops WHERE demo ORDER BY id DESC LIMIT 1`,
    )
    const [row] = rows
    if (!row) return undefined
    return {
      ...toRecord(row),
      createdAt: row.created_at,
      coolingDownMs: Math.max(0, row.created_at.getTime() + startsEveryMs - row.now.getTime()),
      settledForMs: row.settled_at === null ? null : row.now.getTime() - row.settled_at.getTime(),
    }
  }

  async forgetSettled(keptForDays: number, atMost: number): Promise<number> {
    let forgotten = 0
    while (forgotten < atMost && (await this.forgetOldestSettled(keptForDays))) forgotten += 1
    return forgotten
  }

  private forgetOldestSettled(keptForDays: number): Promise<boolean> {
    return this.db.transaction(async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM drops
         WHERE demo AND status = 'settled' AND settled_at < clock_timestamp() - make_interval(days => $1)
         ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [keptForDays],
      )
      const [drop] = rows
      if (!drop) return false
      await client.query('DELETE FROM payments p USING reservations r WHERE p.reservation_id = r.id AND r.drop_id = $1', [drop.id])
      await client.query('DELETE FROM reservations WHERE drop_id = $1', [drop.id])
      await client.query('DELETE FROM purchase_requests WHERE drop_id = $1', [drop.id])
      await client.query('DELETE FROM drop_slots WHERE drop_id = $1', [drop.id])
      await client.query('DELETE FROM drop_stock WHERE drop_id = $1', [drop.id])
      await client.query('DELETE FROM drops WHERE id = $1', [drop.id])
      return true
    })
  }

  start(choice: DemoChoice, admissionRate: number, count: () => Promise<RateLimited | undefined>): Promise<DemoInsert> {
    return this.db.transaction(
      async (client) => {
        const [row] = await insertDemoDrop(client, choice, admissionRate)
        if (!row) return { kind: 'lost' }
        const limited = await count()
        return limited ? { kind: 'limited', limited } : { kind: 'inserted', drop: toRecord(row) }
      },
      (insert) => insert.kind === 'inserted',
    )
  }
}

async function insertDemoDrop(client: pg.PoolClient, { approach, room }: DemoChoice, admissionRate: number): Promise<DemoDropRow[]> {
  const { rows } = await client.query<DemoDropRow>(
    `WITH c AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS now),
       planned AS (SELECT now, now + make_interval(secs => $4) AS start FROM c), created AS (
         INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds, admission_rate, created_at, demo)
         SELECT 'demo', $1, $2, $3, CASE WHEN $3 THEN now ELSE start END, start, start + make_interval(secs => $5), $6,
           CASE WHEN $3 THEN $7::int END, now, true
         FROM planned
         WHERE NOT EXISTS (
           SELECT 1 FROM (SELECT created_at FROM drops WHERE demo ORDER BY id DESC LIMIT 1) latest
           WHERE latest.created_at > planned.now - make_interval(secs => $8))
         ON CONFLICT (demo) WHERE demo AND status <> 'settled' DO NOTHING
         RETURNING ${demoDropColumns}
       ), ${suppliesOfCreated}
       SELECT ${demoDropColumns} FROM created`,
    [stock, approach, room, leadSeconds, sellingSeconds, holdSeconds, admissionRate, startsEveryMs / 1000],
  )
  return rows
}

function toRecord(row: DemoDropRow): DemoDropRecord {
  return {
    id: Number(row.id),
    approach: row.approach,
    room: row.room,
    stock: row.stock,
    status: row.status,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
  }
}
