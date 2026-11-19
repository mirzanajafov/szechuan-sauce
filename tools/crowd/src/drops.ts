import { setTimeout as sleep } from 'node:timers/promises'
import { type Approach, isApproach } from '@szechuan/contracts'
import { now } from '@szechuan/loadgen'
import type pg from 'pg'

export interface DemoDrop {
  id: number
  approach: Approach
  room: boolean
  opensAt: number
  startsAt: number
  endsAt: number
}

const settledPollMs = 500

export async function unsettledDemoDrop(pool: pg.Pool): Promise<DemoDrop | undefined> {
  const {
    rows: [row],
  } = await pool.query<{ id: string; approach: string; room: boolean; opens_at: Date; starts_at: Date; ends_at: Date }>(
    "SELECT id, approach, room, opens_at, starts_at, ends_at FROM drops WHERE demo AND status <> 'settled'",
  )
  if (!row) return undefined
  if (!isApproach(row.approach)) throw new Error(`demo drop ${row.id} has an approach the crowd doesn't know: ${row.approach}`)
  return {
    id: Number(row.id),
    approach: row.approach,
    room: row.room,
    opensAt: row.opens_at.getTime(),
    startsAt: row.starts_at.getTime(),
    endsAt: row.ends_at.getTime(),
  }
}

export async function settledBy(pool: pg.Pool, dropId: number, deadline: number): Promise<boolean> {
  for (;;) {
    const { rows } = await pool.query<{ status: string }>('SELECT status FROM drops WHERE id = $1', [dropId])
    if (rows[0]?.status === 'settled') return true
    if (now() >= deadline) return false
    await sleep(settledPollMs)
  }
}
