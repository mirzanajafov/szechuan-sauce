import { Injectable } from '@nestjs/common'
import { Database } from '../database/database.ts'
import type { Approach, DropStatus } from '../drops/drop-status.ts'
import { suppliesOfCreated } from '../drops/drops.repository.ts'

const stock = 1000
const leadSeconds = 15
const sellingSeconds = 120
const holdSeconds = 10
const startsEveryMs = 10 * 60_000

export interface DemoChoice {
  approach: Approach
  room: boolean
}

export interface DemoDropRecord extends DemoChoice {
  id: number
  stock: number
  status: DropStatus
  startsAt: Date
  endsAt: Date
}

export interface LatestDemoDrop extends DemoDropRecord {
  coolingDownMs: number
}

export interface DemoCounts {
  status: DropStatus
  available: number | null
  held: number
  confirmed: number
}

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
    const { rows } = await this.db.pool.query<DemoDropRow & { created_at: Date; now: Date }>(
      `SELECT ${demoDropColumns}, created_at, clock_timestamp() AS now FROM drops WHERE demo ORDER BY id DESC LIMIT 1`,
    )
    const [row] = rows
    return row && { ...toRecord(row), coolingDownMs: Math.max(0, row.created_at.getTime() + startsEveryMs - row.now.getTime()) }
  }

  async start({ approach, room }: DemoChoice, admissionRate: number): Promise<DemoDropRecord | undefined> {
    const { rows } = await this.db.pool.query<DemoDropRow>(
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
    const [row] = rows
    return row && toRecord(row)
  }

  async unsettled(): Promise<DemoDropRecord[]> {
    const { rows } = await this.db.pool.query<DemoDropRow>(`SELECT ${demoDropColumns} FROM drops WHERE demo AND status <> 'settled' ORDER BY id`)
    return rows.map(toRecord)
  }

  async countsOf(id: number): Promise<DemoCounts> {
    const { rows } = await this.db.pool.query<DemoCounts>(
      `SELECT d.status, s.available,
         (count(r.id) FILTER (WHERE r.status = 'held'))::int AS held,
         (count(r.id) FILTER (WHERE r.status = 'confirmed'))::int AS confirmed
       FROM drops d
       LEFT JOIN drop_stock s ON s.drop_id = d.id
       LEFT JOIN reservations r ON r.drop_id = d.id
       WHERE d.id = $1
       GROUP BY d.id, s.available`,
      [id],
    )
    const [counts] = rows
    if (!counts) throw new Error(`there is no drop ${String(id)}`)
    return counts
  }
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
