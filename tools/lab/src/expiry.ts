import { withClient } from '@szechuan/db'
import { summarize } from '@szechuan/loadgen'
import type { LoggedSweeps } from './container-logs.ts'
import { dockerTime } from './system.ts'
import type { Timed } from './timed.ts'

export interface Lateness {
  count: number
  p50Ms: number
  p99Ms: number
  maxMs: number
}

export interface SweepCost {
  ticksPerSecond: number
  busyShare: number
  tickP50Ms: number
  tickP99Ms: number
}

export interface Expiry {
  lateness: Lateness
  released: number
  workers: Record<string, SweepCost | null>
}

export async function expiryLateness(url: string, dropId: number): Promise<Lateness> {
  const {
    rows: [lateness],
  } = await withClient(url, (db) =>
    db.query<Lateness>(
      `SELECT count(*)::int AS "count",
         coalesce(percentile_disc(0.5) WITHIN GROUP (ORDER BY late_ms), 0) AS "p50Ms",
         coalesce(percentile_disc(0.99) WITHIN GROUP (ORDER BY late_ms), 0) AS "p99Ms",
         coalesce(max(late_ms), 0) AS "maxMs"
       FROM (
         SELECT (extract(epoch FROM released_at - expires_at) * 1000)::float8 AS late_ms
         FROM reservations WHERE drop_id = $1 AND status = 'expired'
       ) late`,
      [dropId],
    ),
  )
  if (!lateness) throw new Error(`reading the lateness of drop ${String(dropId)}'s expired holds returned no row`)
  return lateness
}

export function expiryOf(lateness: Lateness, sweeps: Record<string, readonly LoggedSweeps[]>, drop: Timed): Expiry {
  const during = ({ at }: LoggedSweeps) => dockerTime(at) > drop.startedAt && dockerTime(at) <= drop.endedAt
  return {
    lateness,
    released: Object.values(sweeps)
      .flat()
      .reduce((sum, { released }) => sum + released, 0),
    workers: Object.fromEntries(Object.entries(sweeps).map(([worker, windows]) => [worker, sweepCost(windows.filter(during))])),
  }
}

function sweepCost(windows: readonly LoggedSweeps[]): SweepCost | null {
  if (windows.length === 0) return null
  const spanMs = windows.reduce((sum, { spanMs }) => sum + spanMs, 0)
  const tickMs = windows.flatMap((window) => window.tickMs)
  const { p50, p99 } = summarize(tickMs)
  return {
    ticksPerSecond: (tickMs.length * 1000) / spanMs,
    busyShare: tickMs.reduce((sum, ms) => sum + ms, 0) / spanMs,
    tickP50Ms: p50,
    tickP99Ms: p99,
  }
}
