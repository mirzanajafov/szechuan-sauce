import { setTimeout as sleep } from 'node:timers/promises'
import type { Client } from '@szechuan/db'
import type { Engine } from './engine.ts'
import { type Injection, labContainer } from './injection.ts'
import type { LabApproach } from './runs.ts'
import { allSucceeded } from './settle.ts'
import type { HealthProbe, HealthTarget } from './samplers.ts'
import { containers, healthUrl, label } from './system.ts'

export const kills = ['api-killed', 'worker-killed'] as const
export type Kill = (typeof kills)[number]

export function isKill(fault: string): fault is Kill {
  return kills.some((kill) => kill === fault)
}

const restartAfterMs = 5000
const servedByMs = 60_000
const servedCheckMs = 100
const probeAfterKillMs = 1000
export const takeoverPollMs = 100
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
  servedAt: number | null
  servedAnsweredAt: number | null
  lastProbeError: string | null
  keeper: Keeper | null
}

const container = (name: string): Victim => ({ kind: 'container', name })

export function killsOf(fault: Kill, approach: LabApproach): PlannedKill[] {
  if (fault === 'api-killed') return [{ afterStartMs: 300, victim: container(containers.api(1)) }]
  if (keeperApproaches.includes(approach)) return [1000, 12_000].map((afterStartMs): PlannedKill => ({ afterStartMs, victim: { kind: 'lock holder' } }))
  return [
    { afterStartMs: 1000, victim: container(containers.worker(1)) },
    { afterStartMs: 12_000, victim: container(containers.worker(2)) },
  ]
}

export function healthTargets(fault: Kill, apps: { apis: number; workers: number }): HealthTarget[] {
  const app = fault === 'api-killed' ? 'api' : 'worker'
  const count = fault === 'api-killed' ? apps.apis : apps.workers
  return Array.from({ length: count }, (_, index) => ({ name: containers[app](index + 1), url: healthUrl(app, index + 1) }))
}

export function probeStartsAfterMs(fault: Kill, approach: LabApproach): number {
  return Math.min(...killsOf(fault, approach).map(({ afterStartMs }) => afterStartMs)) + probeAfterKillMs
}

export interface KillInjected {
  fault: Kill
  engine: Engine
  watched: readonly string[]
  startHealth: () => HealthProbe
  health: () => HealthProbe | undefined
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

type KillInjection = Injection & { engine: Engine; watched: readonly string[] }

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

async function startOnTime({ engine, clock }: KillInjection, downtime: Downtime): Promise<void> {
  await clock.until(downtime.startScheduledAt)
  await engine.start(downtime.container)
  downtime.startedAt = (await engine.inspect(downtime.container)).startedAt
}

function lifeOf(downtime: Downtime, downtimes: readonly Downtime[]): { from: number; until: number } | undefined {
  if (downtime.killedAt === null || downtime.startedAt === null) return undefined
  const nextKill = downtimes.find((later) => later.container === downtime.container && later.killScheduledAt > downtime.killScheduledAt)
  return { from: downtime.startedAt, until: nextKill?.killScheduledAt ?? Number.POSITIVE_INFINITY }
}

function firstServed(health: HealthProbe, downtime: Downtime, life: { from: number; until: number }): void {
  const served = health.samples.find(({ target, ok, sentAt }) => target === downtime.container && ok && sentAt >= life.from && sentAt < life.until)
  if (!served) return
  downtime.servedAt = served.sentAt
  downtime.servedAnsweredAt = served.at
}

function lastAnswer(health: HealthProbe, container: string): string {
  const last = health.samples.findLast(({ target }) => target === container)
  if (!last) return health.failure() ?? 'the probe never answered'
  return last.error ?? `HTTP ${String(last.status)}`
}

export async function servedAgain({ clock, drop }: Injection, health: HealthProbe, downtimes: readonly Downtime[]): Promise<void> {
  const deadline = drop.startsAt + servedByMs
  const waiting = downtimes.flatMap((downtime) => {
    const life = lifeOf(downtime, downtimes)
    return life ? [{ downtime, life }] : []
  })
  for (;;) {
    for (const { downtime, life } of waiting) if (downtime.servedAt === null) firstServed(health, downtime, life)
    if (waiting.every(({ downtime }) => downtime.servedAt !== null) || health.failure() !== undefined || clock.now() >= deadline) break
    await sleep(servedCheckMs)
  }
  for (const { downtime } of waiting) if (downtime.servedAt === null) downtime.lastProbeError = lastAnswer(health, downtime.container)
  await health.stop()
}

export function servingProblems({ container, killedAt, startedAt, servedAt, lastProbeError }: Downtime): string[] {
  if (killedAt === null || startedAt === null || servedAt !== null) return []
  return [
    `${container} never answered its health check within ${String(servedByMs / 1000)} s of the drop's start, the last probe saying ${lastProbeError ?? 'nothing'}`,
  ]
}

export async function injectKill(injection: KillInjection, { afterStartMs, victim }: PlannedKill, downtimes: Downtime[]): Promise<void> {
  const killScheduledAt = injection.drop.startsAt + afterStartMs
  await injection.clock.until(killScheduledAt)
  const { name, keeper } = await victimOf(injection, victim)
  if (!injection.watched.includes(name))
    throw new Error(`${name} isn't among the containers the health probe watches (${injection.watched.join(', ')}), so its recovery couldn't be read`)
  await labContainer(injection.engine, name)
  const downtime: Downtime = {
    container: name,
    killScheduledAt,
    killedAt: null,
    startScheduledAt: killScheduledAt + restartAfterMs,
    startedAt: null,
    servedAt: null,
    servedAnsweredAt: null,
    lastProbeError: null,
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
  const starting = killing.catch(() => undefined).then(() => startOnTime(injection, downtime))
  await allSucceeded([killing, watching, starting])
}
