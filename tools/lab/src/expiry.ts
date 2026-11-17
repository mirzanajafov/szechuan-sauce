import { withClient } from '@szechuan/db'
import { type LatencySummary, summarize } from '@szechuan/loadgen'
import type { Sweep } from './container-logs.ts'

export interface SweepTimes {
  ticks: number
  p50Ms: number
  p99Ms: number
  totalMs: number
  ticksPerSecond: number | null
}

export interface Expiry {
  lateness: LatencySummary
  sweeps: SweepTimes
}

export async function expiryLateness(url: string, dropId: number): Promise<LatencySummary> {
  const { rows } = await withClient(url, (db) =>
    db.query<{ late_ms: number }>(
      "SELECT (extract(epoch FROM released_at - expires_at) * 1000)::float8 AS late_ms FROM reservations WHERE drop_id = $1 AND status = 'expired'",
      [dropId],
    ),
  )
  return summarize(rows.map((row) => row.late_ms))
}

export function sweepTimes(sweeps: readonly Sweep[]): SweepTimes {
  const { p50, p99 } = summarize(sweeps.map(({ wallMs }) => wallMs))
  const times = sweeps.map(({ at }) => Date.parse(at)).toSorted((a, b) => a - b)
  const spanMs = (times.at(-1) ?? 0) - (times[0] ?? 0)
  return {
    ticks: sweeps.length,
    p50Ms: p50,
    p99Ms: p99,
    totalMs: sweeps.reduce((sum, { wallMs }) => sum + wallMs, 0),
    ticksPerSecond: spanMs > 0 ? ((sweeps.length - 1) * 1000) / spanMs : null,
  }
}
