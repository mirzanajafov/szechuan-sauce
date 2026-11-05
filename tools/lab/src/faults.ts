import { setTimeout as sleep } from 'node:timers/promises'
import { type Client, withClient } from '@szechuan/db'
import type { Engine } from './engine.ts'
import type { LabApproach } from './runs.ts'
import { type ContainerState, containers } from './system.ts'

export const faults = ['api-killed', 'worker-killed'] as const
export type Fault = (typeof faults)[number]

const landingLimitMs = 100
const restartAfterMs = 5000
const takeoverPollMs = 50
const pollStopsBeforeStartMs = 250
const clockReads = 20
const keeperApproaches: readonly LabApproach[] = ['redis', 'queue']

export type Victim = { kind: 'container'; name: string } | { kind: 'lock holder' }

export interface PlannedKill {
  afterStartMs: number
  victim: Victim
}

export interface Holder {
  pid: number
  host: string
  statementRunning: boolean
}

export interface Downtime {
  container: string
  killScheduledAt: number
  killedAt: number
  startScheduledAt: number
  startedAt: number
  keeper: { statementRunning: boolean; takenOverAfterMs: number | null } | null
}

export interface FaultLog {
  fault: Fault
  clockOffsetMs: number | null
  downtimes: Downtime[]
  failure: string | null
}

const container = (name: string): Victim => ({ kind: 'container', name })

export function killsOf(fault: Fault, approach: LabApproach): PlannedKill[] {
  if (fault === 'api-killed') return [{ afterStartMs: 300, victim: container(containers.api(1)) }]
  if (keeperApproaches.includes(approach)) return [1000, 12_000].map((afterStartMs): PlannedKill => ({ afterStartMs, victim: { kind: 'lock holder' } }))
  return [
    { afterStartMs: 1000, victim: container(containers.worker(1)) },
    { afterStartMs: 12_000, victim: container(containers.worker(2)) },
  ]
}

export async function lockHolder(db: Client, database: string, dropId: number): Promise<Holder | undefined> {
  const { rows } = await db.query<{ pid: number; host: string; running: boolean }>(
    `SELECT a.pid, split_part(a.application_name, ' ', 3) AS host, a.state = 'active' AS running
     FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
     WHERE l.locktype = 'advisory' AND l.granted AND a.datname = $1 AND split_part(a.application_name, ' ', 2) = $2`,
    [database, String(dropId)],
  )
  if (rows.length > 1) throw new Error(`${String(rows.length)} connections hold the lock of drop ${String(dropId)} in ${database}, and a drop has one keeper`)
  const [row] = rows
  if (!row) return undefined
  if (!row.host) throw new Error(`the keeper of drop ${String(dropId)} in ${database} names no host`)
  return { pid: row.pid, host: row.host, statementRunning: row.running }
}

const hostNow = () => performance.timeOrigin + performance.now()

interface VmClock {
  offsetMs: number
  now(): number
  until(at: number): Promise<void>
}

async function vmClock(db: Client): Promise<VmClock> {
  let best = { roundTripMs: Infinity, offsetMs: 0 }
  for (let read = 0; read < clockReads; read += 1) {
    const sentAt = hostNow()
    const {
      rows: [row],
    } = await db.query<{ at: number }>('SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS at')
    const receivedAt = hostNow()
    if (!row) throw new Error('reading the database clock returned no row')
    if (receivedAt - sentAt < best.roundTripMs) best = { roundTripMs: receivedAt - sentAt, offsetMs: row.at - (sentAt + receivedAt) / 2 }
  }
  const { offsetMs } = best
  const now = () => hostNow() + offsetMs
  return { offsetMs, now, until: (at) => sleep(Math.max(0, at - now())) }
}

export interface RunDrop {
  database: string
  id: number
  startsAt: number
}

interface Injection {
  db: Client
  engine: Engine
  drop: RunDrop
  clock: VmClock
}

async function victimOf({ db, drop }: Injection, victim: Victim): Promise<{ name: string; holder: Holder | undefined }> {
  if (victim.kind === 'container') return { name: victim.name, holder: undefined }
  const holder = await lockHolder(db, drop.database, drop.id)
  if (!holder) throw new Error(`no worker held the lock of drop ${String(drop.id)} when its kill was due, as a drop that has settled has no keeper`)
  return { name: holder.host, holder }
}

async function takenOverBefore({ db, drop, clock }: Injection, killedPid: number, killedAt: number, deadline: number): Promise<number | null> {
  for (;;) {
    const holder = await lockHolder(db, drop.database, drop.id)
    if (holder && holder.pid !== killedPid) return clock.now() - killedAt
    if (clock.now() + takeoverPollMs > deadline) return null
    await sleep(takeoverPollMs)
  }
}

async function killedUntilStart(
  injection: Injection,
  name: string,
  holder: Holder | undefined,
  startScheduledAt: number,
): Promise<{ killedAt: number; takenOverAfterMs: number | null }> {
  const { engine, clock } = injection
  try {
    await engine.kill(name)
    const { finishedAt: killedAt } = await engine.times(name)
    const pollUntil = startScheduledAt - pollStopsBeforeStartMs
    return { killedAt, takenOverAfterMs: holder ? await takenOverBefore(injection, holder.pid, killedAt, pollUntil) : null }
  } finally {
    await clock.until(startScheduledAt)
    await engine.start(name)
  }
}

async function downtime(injection: Injection, killScheduledAt: number, victim: Victim): Promise<Downtime> {
  const { engine, clock } = injection
  const startScheduledAt = killScheduledAt + restartAfterMs
  await clock.until(killScheduledAt)
  const { name, holder } = await victimOf(injection, victim)
  const { killedAt, takenOverAfterMs } = await killedUntilStart(injection, name, holder, startScheduledAt)
  const { startedAt } = await engine.times(name)
  return {
    container: name,
    killScheduledAt,
    killedAt,
    startScheduledAt,
    startedAt,
    keeper: holder ? { statementRunning: holder.statementRunning, takenOverAfterMs } : null,
  }
}

export async function inject(engine: Engine, admin: string, drop: RunDrop, fault: Fault, approach: LabApproach): Promise<FaultLog> {
  const log: FaultLog = { fault, clockOffsetMs: null, downtimes: [], failure: null }
  try {
    await withClient(admin, async (db) => {
      const injection = { db, engine, drop, clock: await vmClock(db) }
      log.clockOffsetMs = injection.clock.offsetMs
      for (const { afterStartMs, victim } of killsOf(fault, approach)) log.downtimes.push(await downtime(injection, drop.startsAt + afterStartMs, victim))
    })
  } catch (error) {
    log.failure = String(error)
  }
  return log
}

function offSchedule(action: string, name: string, scheduledAt: number, landedAt: number): string[] {
  const offMs = landedAt - scheduledAt
  if (Math.abs(offMs) <= landingLimitMs) return []
  return [
    `the ${action} of ${name} landed ${Math.abs(offMs).toFixed(0)} ms ${offMs > 0 ? 'late' : 'early'}, more than ${String(landingLimitMs)} ms off its schedule`,
  ]
}

export function faultProblems({ downtimes, failure }: FaultLog): string[] {
  return [
    ...(failure === null ? [] : [`the fault injector failed: ${failure}`]),
    ...downtimes.flatMap((downtime) => [
      ...offSchedule('kill', downtime.container, downtime.killScheduledAt, downtime.killedAt),
      ...offSchedule('start', downtime.container, downtime.startScheduledAt, downtime.startedAt),
    ]),
  ]
}

export function unexplainedStarts(states: readonly ContainerState[], since: number, log: FaultLog | undefined): string[] {
  return states
    .filter(({ startedAt }) => startedAt > since)
    .filter(({ name, startedAt }) => !log?.downtimes.some((downtime) => downtime.container === name && downtime.startedAt === startedAt))
    .map(({ name, startedAt }) => `${name} started at ${new Date(startedAt).toISOString()}, during the run and not by the fault injector`)
}
