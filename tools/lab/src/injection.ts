import type { Client } from '@szechuan/db'
import { now, sleepUntil } from '@szechuan/loadgen'
import type { ContainerInspection, Engine } from './engine.ts'
import { label } from './system.ts'

export const landingLimitMs = 100
const clockReads = 20

export const restartedByDocker = (name: string, count: number) =>
  `${name} has a Docker restart count of ${String(count)}, so Docker restarted it, not the fault injector`

export async function labelledContainer(engine: Engine, name: string): Promise<ContainerInspection> {
  const inspection = await engine.inspect(name)
  if (!inspection.labels.includes(label)) throw new Error(`${name} carries no ${label} label, so the injector leaves it alone`)
  return inspection
}

export async function labContainer(engine: Engine, name: string): Promise<ContainerInspection> {
  const inspection = await labelledContainer(engine, name)
  if (inspection.restartCount > 0) throw new Error(restartedByDocker(name, inspection.restartCount))
  return inspection
}

export interface VmClock {
  offsetMs: number
  now(): number
  until(at: number): Promise<void>
}

export async function databaseClock(db: Client): Promise<number> {
  const {
    rows: [row],
  } = await db.query<{ at: number }>('SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS at')
  if (!row) throw new Error('reading the database clock returned no row')
  return row.at
}

export async function vmClock(db: Client): Promise<VmClock> {
  let best = { roundTripMs: Infinity, offsetMs: 0 }
  for (let read = 0; read < clockReads; read += 1) {
    const sentAt = now()
    const at = await databaseClock(db)
    const receivedAt = now()
    if (receivedAt - sentAt < best.roundTripMs) best = { roundTripMs: receivedAt - sentAt, offsetMs: at - (sentAt + receivedAt) / 2 }
  }
  const { offsetMs } = best
  return { offsetMs, now: () => now() + offsetMs, until: (at) => sleepUntil(at - offsetMs) }
}

export interface RunDrop {
  database: string
  id: number
  startsAt: number
}

export interface Injection {
  db: Client
  admin: string
  drop: RunDrop
  clock: VmClock
}

export function offSchedule(action: string, name: string, scheduledAt: number, landedAt: number | null): string[] {
  if (landedAt === null) return []
  const offMs = landedAt - scheduledAt
  if (Math.abs(offMs) <= landingLimitMs) return []
  return [
    `the ${action} of ${name} landed ${Math.abs(offMs).toFixed(0)} ms ${offMs > 0 ? 'late' : 'early'}, more than ${String(landingLimitMs)} ms off its schedule`,
  ]
}
