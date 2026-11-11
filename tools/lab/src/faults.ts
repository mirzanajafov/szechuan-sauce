import { setTimeout as sleep } from 'node:timers/promises'
import { type Client, withClient } from '@szechuan/db'
import type { Outage } from '@szechuan/invariants'
import { now, sleepUntil } from '@szechuan/loadgen'
import { callTimeoutMs, type ContainerInspection, type Engine } from './engine.ts'
import type { LabApproach } from './runs.ts'
import type { TickFailure } from './container-logs.ts'
import type { AofRecord, AofSampler } from './samplers.ts'
import { allSucceeded } from './settle.ts'
import { median } from './statistics.ts'
import { type ContainerState, containers, label, labAofSidecar } from './system.ts'
import { jitterMs, latencyMs, latencyToxics, type Link } from './toxiproxy.ts'

const kills = ['api-killed', 'worker-killed'] as const
const redisRestarts = ['redis-restarted', 'redis-killed', 'redis-tail-lost', 'redis-wiped'] as const
export const faults = [...kills, 'postgres-slowed', ...redisRestarts] as const
export type Fault = (typeof faults)[number]
export type Kill = (typeof kills)[number]
export type RedisRestart = (typeof redisRestarts)[number]
export type Injected = { fault: Kill; engine: Engine } | { fault: 'postgres-slowed'; link: Link } | { fault: RedisRestart; engine: Engine; aof: AofSampler }

export const isRedisRestart = (fault: Fault): fault is RedisRestart => redisRestarts.some((restart) => restart === fault)

const landingLimitMs = 100
const restartAfterMs = 5000
export const takeoverPollMs = 100
const clockReads = 20
const slowAfterStartMs = 200
const slowForMs = 10_000
const probePairs = 5
const leastAddedMs = 2 * (latencyMs - jitterMs)
const redisStopAfterStartMs = 500
const lostMs = 1000
const pingEveryMs = 50
const answerWithinMs = 10_000
const aofCutShort = /short read while loading the AOF|Truncating the AOF/
const gracefulStops: readonly RedisRestart[] = ['redis-restarted', 'redis-wiped']
const shutdownWithinMs = 1000
const redisCommandTimeoutMs = 2000
const redisTasks = ['reconciling the slots of redis drops', 'moving drops along']
const redisClientErrors = ['Command timed out', 'Reached the max retries per request limit', 'Connection is closed.']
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

export interface ProbePair {
  directMs: number
  proxiedMs: number
}

export interface LinkChange {
  scheduledAt: number
  answeredAt: number | null
  toxics: string[] | null
  probe: ProbePair[] | null
}

export interface Slowdown {
  idle: ProbePair[] | null
  slowed: LinkChange
  restored: LinkChange
}

export interface TailCut {
  cutBackTo: number
  lostWindowMs: number
  firstLostWriteAt: number | null
  lostWritesMs: number | null
  sizeBefore: number
  target: number
  sizeAfter: number | null
}

export interface RedisOutage {
  stopScheduledAt: number
  stopSentAt: number | null
  stoppedAt: number | null
  startedAt: number | null
  answeredAt: number | null
  runIds: { before: string | null; after: string | null }
  addresses: { before: string | null; after: string | null }
  cut: TailCut | null
  emptied: boolean | null
  loadWarnings: string[] | null
}

export interface FaultLog {
  fault: Fault
  clockOffsetMs: number | null
  downtimes: Downtime[]
  slowdown: Slowdown | null
  outage: RedisOutage | null
  failure: string | null
}

const container = (name: string): Victim => ({ kind: 'container', name })
const restartedByDocker = (name: string, count: number) =>
  `${name} has a Docker restart count of ${String(count)}, so Docker restarted it, not the fault injector`

async function labContainer(engine: Engine, name: string): Promise<ContainerInspection> {
  const inspection = await engine.inspect(name)
  if (!inspection.labels.includes(label)) throw new Error(`${name} carries no ${label} label, so the injector leaves it alone`)
  if (inspection.restartCount > 0) throw new Error(restartedByDocker(name, inspection.restartCount))
  return inspection
}

export function killsOf(fault: Kill, approach: LabApproach): PlannedKill[] {
  if (fault === 'api-killed') return [{ afterStartMs: 300, victim: container(containers.api(1)) }]
  if (keeperApproaches.includes(approach)) return [1000, 12_000].map((afterStartMs): PlannedKill => ({ afterStartMs, victim: { kind: 'lock holder' } }))
  return [
    { afterStartMs: 1000, victim: container(containers.worker(1)) },
    { afterStartMs: 12_000, victim: container(containers.worker(2)) },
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

interface VmClock {
  offsetMs: number
  now(): number
  until(at: number): Promise<void>
}

async function databaseClock(db: Client): Promise<number> {
  const {
    rows: [row],
  } = await db.query<{ at: number }>('SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS at')
  if (!row) throw new Error('reading the database clock returned no row')
  return row.at
}

async function vmClock(db: Client): Promise<VmClock> {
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

interface Injection {
  db: Client
  admin: string
  drop: RunDrop
  clock: VmClock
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

async function startOnTime({ engine, clock }: KillInjection, downtime: Downtime): Promise<void> {
  await clock.until(downtime.startScheduledAt)
  await engine.start(downtime.container)
  downtime.startedAt = (await engine.inspect(downtime.container)).startedAt
}

async function injectKill(injection: KillInjection, { afterStartMs, victim }: PlannedKill, downtimes: Downtime[]): Promise<void> {
  const killScheduledAt = injection.drop.startsAt + afterStartMs
  await injection.clock.until(killScheduledAt)
  const { name, keeper } = await victimOf(injection, victim)
  await labContainer(injection.engine, name)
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

async function timedMs(db: Client): Promise<number> {
  const sentAt = now()
  await db.query('SELECT 1')
  return now() - sentAt
}

async function probe(direct: Client, proxied: Client): Promise<ProbePair[]> {
  const pairs: ProbePair[] = []
  for (let pair = 0; pair < probePairs; pair += 1) pairs.push({ directMs: await timedMs(direct), proxiedMs: await timedMs(proxied) })
  return pairs
}

const linkChange = (scheduledAt: number): LinkChange => ({ scheduledAt, answeredAt: null, toxics: null, probe: null })

async function slowOnTime({ clock, db }: Injection, link: Link, slowed: LinkChange): Promise<void> {
  await clock.until(slowed.scheduledAt)
  await link.slow()
  slowed.answeredAt = await databaseClock(db)
}

async function readAfter(link: Link, change: LinkChange, direct: Client, proxied: Client): Promise<void> {
  change.toxics = await link.toxics()
  change.probe = await probe(direct, proxied)
}

async function restoreOnTime({ clock, admin }: Injection, link: Link, restored: LinkChange): Promise<void> {
  await clock.until(restored.scheduledAt)
  await link.restore()
  await withClient(admin, async (direct) => {
    restored.answeredAt = await databaseClock(direct)
    await withClient(link.url, (proxied) => readAfter(link, restored, direct, proxied))
  })
}

async function slowLink(injection: Injection, link: Link, slowdown: Slowdown): Promise<void> {
  await withClient(link.url, async (proxied) => {
    slowdown.idle = await probe(injection.db, proxied)
    const slowing = slowOnTime(injection, link, slowdown.slowed)
    const reading = slowing.then(
      () => readAfter(link, slowdown.slowed, injection.db, proxied),
      () => undefined,
    )
    const restoring = slowing.catch(() => undefined).then(() => restoreOnTime(injection, link, slowdown.restored))
    await allSucceeded([slowing, reading, restoring])
  })
}

export function cutTarget(records: readonly AofRecord[], killedAt: number): AofRecord | undefined {
  return records
    .filter(({ modifiedAt }) => modifiedAt <= killedAt - lostMs)
    .reduce<AofRecord | undefined>((newest, record) => (newest && newest.modifiedAt > record.modifiedAt ? newest : record), undefined)
}

const redisCli = (engine: Engine, ...command: string[]) => engine.exec(labAofSidecar.name, ['redis-cli', '-h', labAofSidecar.redis, '-t', '0.1', ...command])

async function inSidecar(engine: Engine, command: readonly string[]): Promise<string> {
  const { exitCode, output } = await engine.exec(labAofSidecar.name, command)
  if (exitCode !== 0) throw new Error(`${command.join(' ')} in ${labAofSidecar.name} exited with ${String(exitCode)}: ${output.trim()}`)
  return output
}

async function runIdOf(engine: Engine): Promise<string | null> {
  const { exitCode, output } = await redisCli(engine, 'INFO', 'server')
  return exitCode === 0 ? (/^run_id:(\w+)/m.exec(output)?.[1] ?? null) : null
}

const aofSize = async (engine: Engine) => Number((await inSidecar(engine, ['stat', '-c', '%s', labAofSidecar.file])).trim())

export function firstWriteAfter(records: readonly AofRecord[], cutBackTo: number): number | null {
  const later = records.map(({ modifiedAt }) => modifiedAt).filter((modifiedAt) => modifiedAt > cutBackTo)
  return later.length === 0 ? null : Math.min(...later)
}

async function cutTail(engine: Engine, aof: AofSampler, outage: RedisOutage): Promise<void> {
  const failure = aof.failure()
  if (failure !== undefined) throw new Error(`the AOF sidecar failed before the cut, so its last record may be stale: ${failure}`)
  const { records } = aof
  const { finishedAt } = await engine.inspect(containers.redis)
  const target = cutTarget(records, finishedAt)
  if (!target) throw new Error(`the AOF sidecar recorded no size of ${labAofSidecar.file} from before ${new Date(finishedAt - lostMs).toISOString()}`)
  const firstLostWriteAt = firstWriteAfter(records, target.modifiedAt)
  outage.cut = {
    cutBackTo: target.modifiedAt,
    lostWindowMs: finishedAt - target.modifiedAt,
    firstLostWriteAt,
    lostWritesMs: firstLostWriteAt === null ? null : finishedAt - firstLostWriteAt,
    sizeBefore: await aofSize(engine),
    target: target.size,
    sizeAfter: null,
  }
  await inSidecar(engine, ['truncate', '-s', String(target.size), labAofSidecar.file])
  outage.cut.sizeAfter = await aofSize(engine)
}

async function stopRedis({ fault, engine, aof }: RedisInjected, outage: RedisOutage): Promise<void> {
  if (fault === 'redis-restarted') return engine.restart(containers.redis)
  if (fault === 'redis-wiped') {
    await engine.stop(containers.redis)
    outage.emptied = (await inSidecar(engine, ['sh', '-c', 'find /data -mindepth 1 -delete && ls -A /data'])).trim() === ''
    return
  }
  await engine.kill(containers.redis)
  if (fault === 'redis-tail-lost') await cutTail(engine, aof, outage)
}

async function answered({ db, clock }: Injection, engine: Engine): Promise<number | null> {
  const deadline = clock.now() + answerWithinMs
  while (clock.now() < deadline) {
    if ((await redisCli(engine, 'PING')).output.trim() === 'PONG') return databaseClock(db)
    await sleep(pingEveryMs)
  }
  return null
}

async function readBack(injection: Injection, engine: Engine, outage: RedisOutage): Promise<void> {
  const { finishedAt, startedAt, addresses } = await engine.inspect(containers.redis)
  outage.stoppedAt = finishedAt
  outage.startedAt = startedAt
  outage.addresses.after = addresses[0] ?? null
  outage.answeredAt = await answered(injection, engine)
  outage.runIds.after = await runIdOf(engine)
  outage.loadWarnings = (await engine.logsSince(containers.redis, startedAt)).split('\n').filter((line) => aofCutShort.test(line))
}

type RedisInjected = Extract<Injected, { aof: unknown }>

async function restartRedis(injection: Injection, injected: RedisInjected, outage: RedisOutage): Promise<void> {
  const { fault, engine } = injected
  outage.addresses.before = (await labContainer(engine, containers.redis)).addresses[0] ?? null
  outage.runIds.before = await runIdOf(engine)
  await injection.clock.until(outage.stopScheduledAt)
  outage.stopSentAt = await databaseClock(injection.db)
  const stopping = stopRedis(injected, outage)
  const starting = stopping
    .catch(() => undefined)
    .then(async () => {
      if (fault !== 'redis-restarted') await engine.start(containers.redis)
      await readBack(injection, engine, outage)
    })
  await allSucceeded([stopping, starting])
}

const redisOutage = (stopScheduledAt: number): RedisOutage => ({
  stopScheduledAt,
  stopSentAt: null,
  stoppedAt: null,
  startedAt: null,
  answeredAt: null,
  runIds: { before: null, after: null },
  addresses: { before: null, after: null },
  cut: null,
  emptied: null,
  loadWarnings: null,
})

export async function inject(admin: string, drop: RunDrop, injected: Injected, approach: LabApproach): Promise<FaultLog> {
  const log: FaultLog = { fault: injected.fault, clockOffsetMs: null, downtimes: [], slowdown: null, outage: null, failure: null }
  try {
    await withClient(admin, async (db) => {
      const injection = { db, admin, drop, clock: await vmClock(db) }
      log.clockOffsetMs = injection.clock.offsetMs
      if (injected.fault === 'postgres-slowed') {
        const slowedAt = drop.startsAt + slowAfterStartMs
        log.slowdown = { idle: null, slowed: linkChange(slowedAt), restored: linkChange(slowedAt + slowForMs) }
        await slowLink(injection, injected.link, log.slowdown)
      } else if ('aof' in injected) {
        log.outage = redisOutage(drop.startsAt + redisStopAfterStartMs)
        await restartRedis(injection, injected, log.outage)
      } else {
        for (const kill of killsOf(injected.fault, approach)) await injectKill({ ...injection, engine: injected.engine }, kill, log.downtimes)
      }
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

function slowedByMs(pairs: readonly ProbePair[]): number {
  return median(pairs.map(({ directMs, proxiedMs }) => proxiedMs - directMs))
}

function slowdownProblems({ slowed, restored }: Slowdown): string[] {
  const link = 'the link to Postgres'
  const listed = (toxics: readonly string[]) => (toxics.length === 0 ? 'no toxic' : toxics.join(' and '))
  const bothLatencies = (toxics: readonly string[]) => toxics.length === latencyToxics.length && latencyToxics.every((toxic) => toxics.includes(toxic))
  const slowedBy = slowed.probe && slowedByMs(slowed.probe)
  return [
    ...offSchedule('slowdown', link, slowed.scheduledAt, slowed.answeredAt),
    ...offSchedule('restore', link, restored.scheduledAt, restored.answeredAt),
    ...(slowed.toxics && !bothLatencies(slowed.toxics) ? [`Toxiproxy listed ${listed(slowed.toxics)} after the slowdown, not ${listed(latencyToxics)}`] : []),
    ...(restored.toxics && restored.toxics.length > 0 ? [`Toxiproxy still listed ${listed(restored.toxics)} after the restore`] : []),
    ...(slowedBy !== null && slowedBy < leastAddedMs / 2
      ? [
          `after the slowdown the probe through Toxiproxy was ${slowedBy.toFixed(1)} ms slower than the direct one at the median, under half the ${String(leastAddedMs)} ms its toxics add at least`,
        ]
      : []),
  ]
}

function cutProblems({ sizeBefore, target, sizeAfter }: TailCut): string[] {
  return [
    ...(sizeAfter !== null && sizeAfter !== target ? [`the AOF was ${String(sizeAfter)} bytes after the cut, not ${String(target)}`] : []),
    ...(target >= sizeBefore ? [`the cut to ${String(target)} bytes kept all ${String(sizeBefore)} bytes of the AOF`] : []),
  ]
}

const downSince = (fault: RedisRestart, { stopSentAt, stoppedAt }: RedisOutage) => (gracefulStops.includes(fault) ? stopSentAt : stoppedAt)

export const shutdownMsOf = ({ stopSentAt, stoppedAt }: RedisOutage) => (stopSentAt === null || stoppedAt === null ? null : stoppedAt - stopSentAt)

function exitProblems(fault: RedisRestart, { stopSentAt, stoppedAt }: RedisOutage): string[] {
  if (stopSentAt === null) return []
  if (stoppedAt === null) return ['Docker reported no exit of Redis after the stop was sent']
  const iso = (at: number) => new Date(at).toISOString()
  if (stoppedAt < stopSentAt)
    return [`Redis last exited at ${iso(stoppedAt)}, before the stop was sent at ${iso(stopSentAt)}, so nothing shows the stop ended it`]
  const shutdownMs = stoppedAt - stopSentAt
  if (!gracefulStops.includes(fault) || shutdownMs <= shutdownWithinMs) return []
  return [`Redis took ${shutdownMs.toFixed(0)} ms to exit after the stop was sent, more than the ${String(shutdownWithinMs)} ms a graceful stop may take`]
}

function outageProblems(fault: RedisRestart, outage: RedisOutage): string[] {
  const { stopScheduledAt, stopSentAt, startedAt, answeredAt, runIds, addresses, cut, emptied, loadWarnings } = outage
  return [
    ...offSchedule('stop', containers.redis, stopScheduledAt, downSince(fault, outage)),
    ...exitProblems(fault, outage),
    ...(startedAt !== null && answeredAt === null ? [`Redis didn't answer within ${String(answerWithinMs / 1000)} s of its start`] : []),
    ...(stopSentAt !== null && runIds.before === null ? ["Redis's run id couldn't be read before the stop, so nothing can show a new process came back"] : []),
    ...(answeredAt !== null && runIds.after === null ? ["Redis's run id couldn't be read after it answered, so nothing shows a new process came back"] : []),
    ...(runIds.after !== null && runIds.after === runIds.before ? [`Redis kept its run id ${runIds.after}, so it never restarted`] : []),
    ...(startedAt !== null && addresses.before !== null && addresses.after === null ? ['Docker gave Redis no address after its start'] : []),
    ...(addresses.after !== null && addresses.after !== addresses.before
      ? [`Redis came back at ${addresses.after}, not at ${String(addresses.before)}, where the slot sampler connects`]
      : []),
    ...(cut ? cutProblems(cut) : []),
    ...(emptied === false ? ["the data directory wasn't empty when Redis started again"] : []),
    ...(loadWarnings ?? []).map((line) => `Redis loaded the cut AOF short of a whole command: ${line.trim()}`),
  ]
}

export function faultProblems({ fault, downtimes, slowdown, outage, failure }: FaultLog): string[] {
  return [
    ...(failure === null ? [] : [`the fault injector failed: ${failure}`]),
    ...downtimes.flatMap((downtime) => [
      ...offSchedule('kill', downtime.container, downtime.killScheduledAt, downtime.killedAt),
      ...offSchedule('start', downtime.container, downtime.startScheduledAt, downtime.startedAt),
    ]),
    ...(slowdown ? slowdownProblems(slowdown) : []),
    ...(outage && isRedisRestart(fault) ? outageProblems(fault, outage) : []),
  ]
}

function faultsLanded({ downtimes, outage }: FaultLog): boolean {
  return downtimes.some((downtime) => downtime.killedAt !== null) || (outage !== null && outage.stoppedAt !== null)
}

function outagesOf({ fault, outage }: FaultLog): Outage[] {
  if (!outage || !isRedisRestart(fault)) return []
  const down = downSince(fault, outage)
  if (down === null || outage.answeredAt === null) return []
  return [{ downSince: down, answeredAt: outage.answeredAt, lostSince: outage.cut?.cutBackTo ?? null }]
}

export function faultsForCheck(log: FaultLog | undefined): { faults: boolean; outages: Outage[] } {
  return log ? { faults: faultsLanded(log), outages: outagesOf(log) } : { faults: false, outages: [] }
}

const failedOnRedis = ({ task, failure }: TickFailure) => redisTasks.includes(task) && redisClientErrors.some((error) => failure.includes(error))

export function excusedByOutage({ outage }: FaultLog, failures: readonly TickFailure[]): TickFailure[] {
  const from = outage?.stopSentAt ?? null
  const answeredAt = outage?.answeredAt ?? null
  if (from === null || answeredAt === null) return []
  const until = answeredAt + 2 * redisCommandTimeoutMs
  const inWindow = (at: string) => Date.parse(at) >= from && Date.parse(at) <= until
  return failures.filter((failure) => failedOnRedis(failure) && inWindow(failure.at) && failure.recoveredAt !== null && inWindow(failure.recoveredAt))
}

function startedByInjector(log: FaultLog | undefined, { name, startedAt }: ContainerState): boolean {
  const byTheCall = (scheduledAt: number) => startedAt >= scheduledAt - landingLimitMs && startedAt <= scheduledAt + callTimeoutMs
  const outage = log?.outage
  if (outage && name === containers.redis) return outage.startedAt === null ? byTheCall(outage.stopScheduledAt) : outage.startedAt === startedAt
  return (log?.downtimes ?? []).some(
    (downtime) => downtime.container === name && (downtime.startedAt === null ? byTheCall(downtime.startScheduledAt) : downtime.startedAt === startedAt),
  )
}

export function unexplainedStarts(states: readonly ContainerState[], since: number, log: FaultLog | undefined): string[] {
  return states.flatMap((state) => {
    if (state.restartCount > 0) return [restartedByDocker(state.name, state.restartCount)]
    if (state.startedAt <= since || startedByInjector(log, state)) return []
    return [`${state.name} started at ${new Date(state.startedAt).toISOString()}, during the run and not by the fault injector`]
  })
}
