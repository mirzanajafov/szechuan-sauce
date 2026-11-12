import { setTimeout as sleep } from 'node:timers/promises'
import type { Client } from '@szechuan/db'
import type { Engine } from './engine.ts'
import { type Injection, labContainerNeverRestarted, restartedByDocker } from './injection.ts'
import type { LabApproach } from './runs.ts'
import { allSucceeded } from './settle.ts'
import { type HealthProbe, type HealthSample, type HealthTarget, healthTimeoutMs } from './samplers.ts'
import { type App, containers, healthUrl, label } from './system.ts'

export const kills = ['api-killed', 'worker-killed'] as const
export type Kill = (typeof kills)[number]

export function isKill(fault: string): fault is Kill {
  return kills.some((kill) => kill === fault)
}

const restartAfterMs = 5000
export const sendLimitMs = 20
export const lookupLimitMs = 200
export const dockerLimitMs = 500
const servedByMs = 60_000
const servedCheckMs = 100
const probeAfterKillMs = 1000
export const takeoverPollMs = 100
const keeperApproaches: readonly LabApproach[] = ['redis', 'queue']
const labWorker = new RegExp(`^${label}-worker-\\d+$`)

export type Victim = ({ kind: 'container' } & HealthTarget) | { kind: 'lock holder' }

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
  checkedAt: number
  lookupMs: number | null
  killSentAt: number | null
  killedAt: number | null
  startScheduledAt: number
  startSentAt: number | null
  startedAt: number | null
  servedAt: number | null
  servedAnsweredAt: number | null
  lastProbeError: string | null
  keeper: Keeper | null
}

const watched = (app: App, index: number): HealthTarget => ({ name: containers[app](index), url: healthUrl(app, index) })
const container = (app: App, index: number): Victim => ({ kind: 'container', ...watched(app, index) })

export function killsOf(fault: Kill, approach: LabApproach): PlannedKill[] {
  if (fault === 'api-killed') return [{ afterStartMs: 300, victim: container('api', 1) }]
  if (keeperApproaches.includes(approach)) return [1000, 12_000].map((afterStartMs): PlannedKill => ({ afterStartMs, victim: { kind: 'lock holder' } }))
  return [
    { afterStartMs: 1000, victim: container('worker', 1) },
    { afterStartMs: 12_000, victim: container('worker', 2) },
  ]
}

export function healthTargets(fault: Kill, approach: LabApproach, workers: number): HealthTarget[] {
  const targets = killsOf(fault, approach).flatMap(({ victim }) =>
    victim.kind === 'container' ? [{ name: victim.name, url: victim.url }] : Array.from({ length: workers }, (_, index) => watched('worker', index + 1)),
  )
  return [...new Map(targets.map((target) => [target.name, target])).values()]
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

export type KillInjection = Injection & { engine: Engine; watched: readonly string[] }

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

async function killAndRead({ engine, db, clock }: KillInjection, downtime: Downtime): Promise<number> {
  const { container: name, keeper } = downtime
  downtime.killSentAt = clock.now()
  const [running] = await Promise.all([keeper ? statementRunningOf(db, keeper.pid).catch(() => undefined) : undefined, engine.kill(name)])
  if (keeper && running !== undefined) keeper.statementRunning = running
  const { finishedAt, restartCount } = await engine.inspect(name).catch((error: unknown) => {
    throw new Error(
      `Docker hadn't restarted ${name} when the injector checked it before the kill, but reading it after the kill failed, so a restart since can't be ruled out: ${String(error)}`,
      {
        cause: error,
      },
    )
  })
  downtime.killedAt = finishedAt
  if (restartCount > 0) throw new Error(restartedByDocker(name, restartCount))
  return finishedAt
}

async function startOnTime({ engine, clock }: KillInjection, downtime: Downtime): Promise<void> {
  await clock.until(downtime.startScheduledAt)
  downtime.startSentAt = clock.now()
  await engine.start(downtime.container)
  downtime.startedAt = (await engine.inspect(downtime.container)).startedAt
}

function lifeOf(downtime: Downtime, downtimes: readonly Downtime[]): { from: number; until: number } | undefined {
  if (downtime.killedAt === null || downtime.startedAt === null) return undefined
  const nextKill = downtimes.find((later) => later.container === downtime.container && later.killScheduledAt > downtime.killScheduledAt)
  return { from: downtime.startedAt, until: nextKill?.killScheduledAt ?? Number.POSITIVE_INFINITY }
}

function earliestServed(health: HealthProbe, container: string, life: { from: number; until: number }): HealthSample | undefined {
  return health.samples
    .filter(({ target, ok, sentAt }) => target === container && ok && sentAt >= life.from && sentAt < life.until)
    .reduce<HealthSample | undefined>((earliest, sample) => (earliest && earliest.sentAt <= sample.sentAt ? earliest : sample), undefined)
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
  const allAnswered = () => waiting.every(({ downtime, life }) => earliestServed(health, downtime.container, life))
  while (!allAnswered() && health.failure() === undefined && clock.now() < deadline) await sleep(servedCheckMs)
  if (allAnswered() && clock.now() < deadline) await sleep(Math.min(healthTimeoutMs, deadline - clock.now()))
  for (const { downtime, life } of waiting) {
    const served = earliestServed(health, downtime.container, life)
    if (served) {
      downtime.servedAt = served.sentAt
      downtime.servedAnsweredAt = served.at
    } else downtime.lastProbeError = lastAnswer(health, downtime.container)
  }
  await health.stop()
}

export interface Landing {
  container: string
  checksLateMs: number
  lookupMs: number | null
  killSentLateMs: number | null
  killDockerMs: number | null
  startSentLateMs: number | null
  startDockerMs: number | null
}

const lateBy = (scheduledAt: number, sentAt: number | null) => (sentAt === null ? null : sentAt - scheduledAt)
const tookDocker = (sentAt: number | null, landedAt: number | null) => (sentAt === null || landedAt === null ? null : landedAt - sentAt)

export function landingOf({
  container,
  killScheduledAt,
  checkedAt,
  lookupMs,
  killSentAt,
  killedAt,
  startScheduledAt,
  startSentAt,
  startedAt,
}: Downtime): Landing {
  return {
    container,
    checksLateMs: checkedAt - killScheduledAt,
    lookupMs,
    killSentLateMs: lateBy(Math.max(killScheduledAt, checkedAt) + (lookupMs ?? 0), killSentAt),
    killDockerMs: tookDocker(killSentAt, killedAt),
    startSentLateMs: lateBy(startScheduledAt, startSentAt),
    startDockerMs: tookDocker(startSentAt, startedAt),
  }
}

function callProblems(action: 'kill' | 'start', container: string, sentLateMs: number | null, dockerMs: number | null): string[] {
  return [
    ...(sentLateMs !== null && sentLateMs > sendLimitMs
      ? [`the injector sent the ${action} of ${container} ${sentLateMs.toFixed(0)} ms late, more than ${String(sendLimitMs)} ms`]
      : []),
    ...(dockerMs !== null && dockerMs > dockerLimitMs
      ? [`Docker took ${dockerMs.toFixed(0)} ms to ${action} ${container} after the injector sent it, more than ${String(dockerLimitMs)} ms`]
      : []),
    ...(dockerMs !== null && dockerMs < 0
      ? [`Docker's time for the ${action} of ${container} falls ${(-dockerMs).toFixed(0)} ms before the injector sent it, so a clock step hides when it landed`]
      : []),
  ]
}

export function landingProblems(downtime: Downtime): string[] {
  const { container, checksLateMs, lookupMs, killSentLateMs, killDockerMs, startSentLateMs, startDockerMs } = landingOf(downtime)
  return [
    ...(checksLateMs > 0 ? [`the injector's checks before the kill of ${container} ended ${checksLateMs.toFixed(0)} ms after it was due`] : []),
    ...(lookupMs !== null && lookupMs > lookupLimitMs
      ? [`looking up the drop's keeper took ${lookupMs.toFixed(0)} ms before the kill of ${container}, more than ${String(lookupLimitMs)} ms`]
      : []),
    ...callProblems('kill', container, killSentLateMs, killDockerMs),
    ...callProblems('start', container, startSentLateMs, startDockerMs),
  ]
}

export function servingProblems({ container, killedAt, startedAt, servedAt, lastProbeError }: Downtime): string[] {
  if (killedAt === null || startedAt === null || servedAt !== null) return []
  return [
    `${container} never answered its health check within ${String(servedByMs / 1000)} s of the drop's start, the last probe saying ${lastProbeError ?? 'nothing'}`,
  ]
}

export async function injectKill(injection: KillInjection, { afterStartMs, victim }: PlannedKill, downtimes: Downtime[]): Promise<void> {
  const killScheduledAt = injection.drop.startsAt + afterStartMs
  const unwatched = (name: string) =>
    new Error(`${name} isn't among the containers the health probe watches (${injection.watched.join(', ')}), so its recovery couldn't be read`)
  if (victim.kind === 'container' && !injection.watched.includes(victim.name)) throw unwatched(victim.name)
  const candidates = victim.kind === 'container' ? [victim.name] : injection.watched.filter((name) => labWorker.test(name))
  await Promise.all(candidates.map((candidate) => labContainerNeverRestarted(injection.engine, candidate)))
  const checkedAt = injection.clock.now()
  await injection.clock.until(killScheduledAt)
  const lookupStartedAt = injection.clock.now()
  const { name, keeper } = await victimOf(injection, victim)
  const lookupMs = victim.kind === 'container' ? null : injection.clock.now() - lookupStartedAt
  if (!injection.watched.includes(name)) throw unwatched(name)
  const downtime: Downtime = {
    container: name,
    killScheduledAt,
    checkedAt,
    lookupMs,
    killSentAt: null,
    killedAt: null,
    startScheduledAt: killScheduledAt + restartAfterMs,
    startSentAt: null,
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
