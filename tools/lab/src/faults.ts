import { setTimeout as sleep } from 'node:timers/promises'
import { type Client, withClient } from '@szechuan/db'
import { now, sleepUntil } from '@szechuan/loadgen'
import { callTimeoutMs, type Engine } from './engine.ts'
import type { LabApproach } from './runs.ts'
import { allSucceeded } from './settle.ts'
import { type ContainerState, containers, label } from './system.ts'

export const faults = ['api-killed', 'worker-killed'] as const
export type Fault = (typeof faults)[number]

const landingLimitMs = 100
const restartAfterMs = 5000
const takeoverPollMs = 100
const clockReads = 20
const keeperApproaches: readonly LabApproach[] = ['redis', 'queue']
const labWorker = new RegExp(`^${label}-worker-\\d+$`)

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

export type Keeper = Omit<Holder, 'host'> & { takenOverAfterMs: number | null }

export interface Downtime {
  container: string
  killScheduledAt: number
  killedAt: number | null
  startScheduledAt: number
  startedAt: number | null
  keeper: Keeper | null
}

export interface FaultLog {
  fault: Fault
  clockOffsetMs: number | null
  downtimes: Downtime[]
  failure: string | null
}

const container = (name: string): Victim => ({ kind: 'container', name })
const restartedByDocker = (name: string, count: number) =>
  `${name} has a Docker restart count of ${String(count)}, so Docker restarted it, not the fault injector`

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
    `SELECT DISTINCT a.pid, split_part(a.application_name, ' ', 3) AS host, a.state = 'active' AS running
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

interface VmClock {
  offsetMs: number
  now(): number
  until(at: number): Promise<void>
}

async function vmClock(db: Client): Promise<VmClock> {
  let best = { roundTripMs: Infinity, offsetMs: 0 }
  for (let read = 0; read < clockReads; read += 1) {
    const sentAt = now()
    const {
      rows: [row],
    } = await db.query<{ at: number }>('SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS at')
    const receivedAt = now()
    if (!row) throw new Error('reading the database clock returned no row')
    if (receivedAt - sentAt < best.roundTripMs) best = { roundTripMs: receivedAt - sentAt, offsetMs: row.at - (sentAt + receivedAt) / 2 }
  }
  const { offsetMs } = best
  return { offsetMs, now: () => now() + offsetMs, until: (at) => sleepUntil(at - offsetMs) }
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

async function victimOf({ db, drop }: Injection, victim: Victim): Promise<{ name: string; keeper: Keeper | null }> {
  if (victim.kind === 'container') return { name: victim.name, keeper: null }
  const holder = await lockHolder(db, drop.database, drop.id)
  if (!holder) throw new Error(`no worker held the lock of drop ${String(drop.id)} when its kill was due, as a drop that has settled has no keeper`)
  if (!labWorker.test(holder.host)) throw new Error(`the keeper of drop ${String(drop.id)} runs on ${holder.host}, which is no lab worker, so it is not killed`)
  return { name: holder.host, keeper: { pid: holder.pid, statementRunning: holder.statementRunning, takenOverAfterMs: null } }
}

async function takenOverBefore({ db, drop, clock }: Injection, killedPid: number, killedAt: number, deadline: number): Promise<number | null> {
  for (;;) {
    const holder = await lockHolder(db, drop.database, drop.id)
    if (holder && holder.pid !== killedPid) return clock.now() - killedAt
    const leftMs = deadline - clock.now()
    if (leftMs <= 0) return null
    await sleep(Math.min(takeoverPollMs, leftMs))
  }
}

async function statementRunningOf(db: Client, pid: number): Promise<boolean | undefined> {
  const { rows } = await db.query<{ running: boolean }>("SELECT state = 'active' AS running FROM pg_stat_activity WHERE pid = $1", [pid])
  return rows[0]?.running
}

async function killAndRead({ engine, db }: Injection, downtime: Downtime): Promise<number> {
  const { container: name, keeper } = downtime
  const [running] = await Promise.all([keeper ? statementRunningOf(db, keeper.pid) : undefined, engine.kill(name)])
  if (keeper && running !== undefined) keeper.statementRunning = running
  const { finishedAt } = await engine.inspect(name)
  downtime.killedAt = finishedAt
  return finishedAt
}

async function startOnTime({ engine, clock }: Injection, downtime: Downtime): Promise<void> {
  await clock.until(downtime.startScheduledAt)
  await engine.start(downtime.container)
  downtime.startedAt = (await engine.inspect(downtime.container)).startedAt
}

async function injectKill(injection: Injection, { afterStartMs, victim }: PlannedKill, downtimes: Downtime[]): Promise<void> {
  const killScheduledAt = injection.drop.startsAt + afterStartMs
  await injection.clock.until(killScheduledAt)
  const { name, keeper } = await victimOf(injection, victim)
  const { labels, restartCount } = await injection.engine.inspect(name)
  if (!labels.includes(label)) throw new Error(`${name} carries no ${label} label, so the injector leaves it alone`)
  if (restartCount > 0) throw new Error(restartedByDocker(name, restartCount))
  const downtime: Downtime = { container: name, killScheduledAt, killedAt: null, startScheduledAt: killScheduledAt + restartAfterMs, startedAt: null, keeper }
  downtimes.push(downtime)
  const killing = killAndRead(injection, downtime)
  const watching = killing.then(
    async (killedAt) => {
      if (keeper) keeper.takenOverAfterMs = await takenOverBefore(injection, keeper.pid, killedAt, downtime.startScheduledAt)
    },
    () => undefined,
  )
  const starting = killing.catch(() => undefined).then(() => startOnTime(injection, downtime))
  await allSucceeded([killing, watching, starting])
}

export async function inject(engine: Engine, admin: string, drop: RunDrop, fault: Fault, approach: LabApproach): Promise<FaultLog> {
  const log: FaultLog = { fault, clockOffsetMs: null, downtimes: [], failure: null }
  try {
    await withClient(admin, async (db) => {
      const injection = { db, engine, drop, clock: await vmClock(db) }
      log.clockOffsetMs = injection.clock.offsetMs
      for (const kill of killsOf(fault, approach)) await injectKill(injection, kill, log.downtimes)
    })
  } catch (error) {
    log.failure = String(error)
  }
  return log
}

function offSchedule(action: string, name: string, scheduledAt: number, landedAt: number | null): string[] {
  if (landedAt === null) return []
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

function startedByInjector(downtimes: readonly Downtime[], { name, startedAt }: ContainerState): boolean {
  const byTheCall = ({ startScheduledAt }: Downtime) => startedAt >= startScheduledAt - landingLimitMs && startedAt <= startScheduledAt + callTimeoutMs
  return downtimes.some((downtime) => downtime.container === name && (downtime.startedAt === null ? byTheCall(downtime) : downtime.startedAt === startedAt))
}

export function unexplainedStarts(states: readonly ContainerState[], since: number, log: FaultLog | undefined): string[] {
  return states.flatMap((state) => {
    if (state.restartCount > 0) return [restartedByDocker(state.name, state.restartCount)]
    if (state.startedAt <= since || startedByInjector(log?.downtimes ?? [], state)) return []
    return [`${state.name} started at ${new Date(state.startedAt).toISOString()}, during the run and not by the fault injector`]
  })
}
