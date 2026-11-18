import { Injectable } from '@nestjs/common'
import type pg from 'pg'
import { Database } from '../database/database.ts'
import type { Approach, DropStatus, LifecycleFacts } from './drop-status.ts'

const sellable = `CASE WHEN d.approach = 'redis'
  THEN EXISTS (
    SELECT 1 FROM drop_slots s
    WHERE s.drop_id = d.id AND NOT EXISTS (
      SELECT 1 FROM reservations r WHERE r.drop_id = s.drop_id AND r.slot = s.slot AND r.status IN ('held', 'confirmed')))
  ELSE (
    SELECT s.available > 0 AND (s.sold_out_from IS NULL OR EXISTS (
      SELECT 1 FROM purchase_requests p WHERE p.drop_id = s.drop_id AND p.status = 'pending' AND p.id < s.sold_out_from))
    FROM drop_stock s WHERE s.drop_id = d.id)
END`

export const suppliesOfCreated = `stock AS (
  INSERT INTO drop_stock (drop_id, available) SELECT id, stock FROM created WHERE approach <> 'redis'
), slots AS (
  INSERT INTO drop_slots (drop_id, slot) SELECT id, generate_series(1, stock) FROM created WHERE approach = 'redis'
)`

export interface DropConfig {
  name: string
  stock: number
  approach: Approach
  room: boolean
  opensAt: Date
  startsAt: Date
  endsAt: Date
  holdSeconds: number
  admissionRate: number | null
}

export interface Drop extends DropConfig {
  id: number
  status: DropStatus
  endedAt: Date | null
  settledAt: Date | null
  createdAt: Date
}

export interface KeptDrop {
  id: number
  status: DropStatus
  createdAt: Date
  startsAt: Date
  endsAt: Date
  endedAt: Date | null
  stock: number
  hasLiveHolds: boolean
  now: Date
}

export interface LifecycleDrop extends LifecycleFacts {
  id: number
}

export interface RoomDropToAdmit {
  id: number
  approach: Approach
  admissionRate: number
  endsAt: Date
  ended: boolean
  roomCursor: number | null
}

export interface DropSupply {
  stock: number
  available: number | null
  held: number
  confirmed: number
}

export interface QueueDrop {
  id: number
  startsAt: Date
  room: boolean
}

interface DropRow {
  id: string
  name: string
  stock: number
  approach: Approach
  room: boolean
  opens_at: Date
  starts_at: Date
  ends_at: Date
  hold_seconds: number
  admission_rate: number | null
  status: DropStatus
  ended_at: Date | null
  settled_at: Date | null
  created_at: Date
}

interface KeptRow {
  id: string
  status: DropStatus
  created_at: Date
  starts_at: Date
  ends_at: Date
  ended_at: Date | null
  stock: number
  has_live_holds: boolean
  now: Date
}

interface LifecycleRow {
  id: string
  status: DropStatus
  approach: Approach
  room: boolean
  opens_at: Date
  starts_at: Date
  ends_at: Date
  ended_at: Date | null
  now: Date
  has_available: boolean
  has_live_holds: boolean
  has_pending_requests: boolean
}

@Injectable()
export class DropsRepository {
  constructor(private readonly db: Database) {}

  async create(config: DropConfig): Promise<number> {
    const { rows } = await this.db.pool.query<{ id: string }>(
      `WITH created AS (
         INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds, admission_rate)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, stock, approach
       ), ${suppliesOfCreated}
       SELECT id FROM created`,
      [config.name, config.stock, config.approach, config.room, config.opensAt, config.startsAt, config.endsAt, config.holdSeconds, config.admissionRate],
    )
    const created = rows[0]
    if (!created) throw new Error('inserting a drop returned no id')
    return Number(created.id)
  }

  async find(id: number): Promise<Drop | undefined> {
    const { rows } = await this.db.pool.query<DropRow>(
      `SELECT id, name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds, admission_rate, status, ended_at, settled_at, created_at
       FROM drops WHERE id = $1`,
      [id],
    )
    const row = rows[0]
    return row && toDrop(row)
  }

  async lifecycleFacts(): Promise<LifecycleDrop[]> {
    const { rows } = await this.db.pool.query<LifecycleRow>(
      `WITH c AS (SELECT clock_timestamp() AS now)
       SELECT d.id, d.status, d.approach, d.room, d.opens_at, d.starts_at, d.ends_at, d.ended_at, c.now,
         CASE WHEN d.status = 'ended' OR c.now < d.starts_at THEN false ELSE ${sellable} END AS has_available,
         EXISTS (SELECT 1 FROM reservations r WHERE r.drop_id = d.id AND r.status = 'held') AS has_live_holds,
         d.approach = 'queue' AND EXISTS (SELECT 1 FROM purchase_requests p WHERE p.drop_id = d.id AND p.status = 'pending') AS has_pending_requests
       FROM drops d CROSS JOIN c
       WHERE d.status <> 'settled'
         AND CASE WHEN d.approach = 'redis' THEN EXISTS (SELECT 1 FROM drop_slots WHERE drop_id = d.id) ELSE EXISTS (SELECT 1 FROM drop_stock WHERE drop_id = d.id) END`,
    )
    return rows.map((row) => ({
      id: Number(row.id),
      status: row.status,
      approach: row.approach,
      room: row.room,
      opensAt: row.opens_at,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      endedAt: row.ended_at,
      now: row.now,
      hasAvailable: row.has_available,
      hasLiveHolds: row.has_live_holds,
      hasPendingRequests: row.has_pending_requests,
    }))
  }

  async roomDropsToAdmit(): Promise<RoomDropToAdmit[]> {
    const { rows } = await this.db.pool.query<{
      id: string
      approach: Approach
      admission_rate: number
      ends_at: Date
      status: DropStatus
      room_cursor: number | null
    }>(
      `SELECT id, approach, admission_rate, ends_at, status, room_cursor FROM drops
       WHERE room AND status IN ('selling', 'sold_out', 'ended')
       ORDER BY id`,
    )
    return rows.map((row) => ({
      id: Number(row.id),
      approach: row.approach,
      admissionRate: row.admission_rate,
      endsAt: row.ends_at,
      ended: row.status === 'ended',
      roomCursor: row.room_cursor,
    }))
  }

  async supplyOf(id: number): Promise<DropSupply> {
    const { rows } = await this.db.pool.query<DropSupply>(
      `SELECT d.stock, s.available,
         (count(r.id) FILTER (WHERE r.status = 'held'))::int AS held,
         (count(r.id) FILTER (WHERE r.status = 'confirmed'))::int AS confirmed
       FROM drops d
       LEFT JOIN drop_stock s ON s.drop_id = d.id
       LEFT JOIN reservations r ON r.drop_id = d.id
       WHERE d.id = $1
       GROUP BY d.id, s.available`,
      [id],
    )
    const [supply] = rows
    if (!supply) throw new Error(`there is no drop ${String(id)}`)
    return supply
  }

  async canStillSell(id: number): Promise<boolean> {
    const { rows } = await this.db.pool.query<{ sells: boolean }>(`SELECT ${sellable} AS sells FROM drops d WHERE d.id = $1`, [id])
    const [drop] = rows
    if (!drop) throw new Error(`there is no drop ${String(id)}`)
    return drop.sells
  }

  async saveRoomCursor(id: number, cursor: number): Promise<void> {
    await this.db.pool.query('UPDATE drops SET room_cursor = $2 WHERE id = $1 AND (room_cursor IS NULL OR room_cursor < $2)', [id, cursor])
  }

  async queueDropsToDecide(): Promise<QueueDrop[]> {
    const { rows } = await this.db.pool.query<{ id: string; starts_at: Date; room: boolean }>(
      `SELECT d.id, d.starts_at, d.room FROM drops d
       WHERE d.approach = 'queue' AND d.status <> 'settled' AND EXISTS (SELECT 1 FROM drop_stock s WHERE s.drop_id = d.id)
       ORDER BY d.id`,
    )
    return rows.map((row) => ({ id: Number(row.id), startsAt: row.starts_at, room: row.room }))
  }

  async redisDropsToKeep(): Promise<KeptDrop[]> {
    const { rows } = await this.db.pool.query<KeptRow>(
      `WITH c AS (SELECT clock_timestamp() AS now)
       SELECT d.id, d.status, d.created_at, d.starts_at, d.ends_at, d.ended_at, d.stock, c.now,
         EXISTS (SELECT 1 FROM reservations r WHERE r.drop_id = d.id AND r.status = 'held') AS has_live_holds
       FROM drops d CROSS JOIN c
       WHERE d.approach = 'redis' AND d.status <> 'settled' AND EXISTS (SELECT 1 FROM drop_slots s WHERE s.drop_id = d.id)
       ORDER BY d.id`,
    )
    return rows.map((row) => ({
      id: Number(row.id),
      status: row.status,
      createdAt: row.created_at,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      endedAt: row.ended_at,
      stock: row.stock,
      hasLiveHolds: row.has_live_holds,
      now: row.now,
    }))
  }

  async advance(id: number, from: DropStatus, to: DropStatus, connection: pg.Pool | pg.ClientBase = this.db.pool): Promise<boolean> {
    const { rowCount } = await connection.query(
      `WITH c AS (SELECT clock_timestamp() AS now)
       UPDATE drops d SET status = $3::drop_status,
         ended_at = CASE WHEN $3::drop_status = 'ended' THEN c.now ELSE ended_at END,
         settled_at = CASE WHEN $3::drop_status = 'settled' THEN c.now ELSE settled_at END
       FROM c
       WHERE d.id = $1 AND d.status = $2
         AND ($3::drop_status <> 'ended' OR c.now >= d.ends_at OR NOT ${sellable})
         AND ($3::drop_status <> 'settled' OR (
           NOT EXISTS (SELECT 1 FROM reservations WHERE drop_id = $1 AND status = 'held')
           AND NOT EXISTS (SELECT 1 FROM purchase_requests WHERE drop_id = $1 AND status = 'pending')))`,
      [id, from, to],
    )
    return rowCount === 1
  }
}

function toDrop(row: DropRow): Drop {
  return {
    id: Number(row.id),
    name: row.name,
    stock: row.stock,
    approach: row.approach,
    room: row.room,
    opensAt: row.opens_at,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    holdSeconds: row.hold_seconds,
    admissionRate: row.admission_rate,
    status: row.status,
    endedAt: row.ended_at,
    settledAt: row.settled_at,
    createdAt: row.created_at,
  }
}
