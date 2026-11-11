import { setTimeout as sleep } from 'node:timers/promises'
import type { Client } from '@szechuan/db'
import type { Engine } from './engine.ts'
import { type Injection, labContainer } from './injection.ts'
import type { LabApproach } from './runs.ts'
import { allSucceeded } from './settle.ts'
import { type App, containers, healthProbe, label } from './system.ts'

export const kills = ['api-killed', 'worker-killed'] as const
export type Kill = (typeof kills)[number]

const restartAfterMs = 5000
const servedWithinMs = 5000
const servePollMs = 50
export const takeoverPollMs = 100
const keeperApproaches: readonly LabApproach[] = ['redis', 'queue']
const labWorker = new RegExp(`^${label}-worker-\\d+$`)

export type Victim = { kind: 'container'; name: string } | { kind: 'lock holder' }

export interface PlannedKill {
  afterStartMs: number
  victim: Victim
  app: App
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
  servedAt: number | null
  keeper: Keeper | null
}

const container = (name: string): Victim => ({ kind: 'container', name })

export function killsOf(fault: Kill, approach: LabApproach): PlannedKill[] {
  if (fault === 'api-killed') return [{ afterStartMs: 300, victim: container(containers.api(1)), app: 'api' }]
  if (keeperApproaches.includes(approach))
    return [1000, 12_000].map((afterStartMs): PlannedKill => ({ afterStartMs, victim: { kind: 'lock holder' }, app: 'worker' }))
  return [
    { afterStartMs: 1000, victim: container(containers.worker(1)), app: 'worker' },
    { afterStartMs: 12_000, victim: container(containers.worker(2)), app: 'worker' },
  ]
}

export async function lockHolder(db: Client, database: string, dropId: number): Promise<Holder | undefined> {
  const { rows } = await db.query<{ pid: number; host: string; running: boolean }>(
    `SELECT DISTINCT a.pid, split_part(a.application_name, ' ', 3) AS host, coalesce(a.state = 'active', false) AS running
     FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
     WHERE l.locktype = 'advisory' AND l.granted AND a.datname = $1 AND split_part(a.application_name, ' ', 2) = $2`,
    [database, String(dropId)],
  )
  if (rows.length > 1) throw new Error(`${String(rows.length)} connections hold the lock of drop ${String(dropId)} in ${database}, and a drop has one keeper`)
  const [row] = rows
  return row && { pid: row.pid, host: row.host, statementRunning: row.running }
}

type KillInjection = Injection & { engine: Engine }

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
  const { rows } = await db.query<{ running: boolean }>("SELECT coalesce(state = 'active', false) AS running FROM pg_stat_activity WHERE pid = $1", [pid])
  return rows[0]?.running
}

async function killAndRead({ engine, db }: KillInjection, downtime: Downtime): Promise<number> {
  const { container: name, keeper } = downtime
  const [running] = await Promise.all([keeper ? statementRunningOf(db, keeper.pid).catch(() => undefined) : undefined, engine.kill(name)])
  if (keeper && running !== undefined) keeper.statementRunning = running
  const { finishedAt } = await engine.inspect(name)
  downtime.killedAt = finishedAt
  return finishedAt
}

async function startOnTime({ engine, clock }: KillInjection, downtime: Downtime, app: App): Promise<void> {
  await clock.until(downtime.startScheduledAt)
  await engine.start(downtime.container)
  downtime.startedAt = (await engine.inspect(downtime.container)).startedAt
  const deadline = clock.now() + servedWithinMs
  for (;;) {
    const served = await engine.exec(downtime.container, healthProbe(app)).then(
      ({ exitCode }) => exitCode === 0,
      () => false,
    )
    if (served) {
      downtime.servedAt = clock.now()
      return
    }
    if (clock.now() > deadline) throw new Error(`${downtime.container} did not answer its health check within ${String(servedWithinMs)} ms of its start`)
    await sleep(servePollMs)
  }
}

export async function injectKill(injection: KillInjection, { afterStartMs, victim, app }: PlannedKill, downtimes: Downtime[]): Promise<void> {
  const killScheduledAt = injection.drop.startsAt + afterStartMs
  await injection.clock.until(killScheduledAt)
  const { name, keeper } = await victimOf(injection, victim)
  await labContainer(injection.engine, name)
  const downtime: Downtime = {
    container: name,
    killScheduledAt,
    killedAt: null,
    startScheduledAt: killScheduledAt + restartAfterMs,
    startedAt: null,
    servedAt: null,
    keeper,
  }
  downtimes.push(downtime)
  const killing = killAndRead(injection, downtime)
  const watching = killing.then(
    async (killedAt) => {
      if (keeper) keeper.takenOverAfterMs = await takenOverBefore(injection, keeper.pid, killedAt, downtime.startScheduledAt)
    },
    () => undefined,
  )
  const starting = killing.catch(() => undefined).then(() => startOnTime(injection, downtime, app))
  await allSucceeded([killing, watching, starting])
}
