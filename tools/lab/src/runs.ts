import { type BotMutant, fields } from '@szechuan/contracts'
import { setTimeout as sleep } from 'node:timers/promises'
import { createDatabase, databaseUrl, dropDatabase, uniqueDatabaseName, withClient } from '@szechuan/db'
import { type Approach, checkRun, createChangeSlot, redisKeysOf, type SlotSample, type Verdict, type Violation } from '@szechuan/invariants'
import {
  burstBuyers,
  capacityWindow,
  constantCount,
  humans,
  labBuyer,
  parseShardOutput,
  phoneSolveTimes,
  scriptSolveTimes,
  type RequestRecord,
  requestTimeoutMs,
  type SolveTimes,
  swarmLeadRefusal,
  toldFrom,
} from '@szechuan/loadgen'
import { openingMarginMs } from '../../../apps/api/src/config.ts'
import { clientBackendsAt } from './backends.ts'
import { coincidences, type ExplainedViolation, explainedBySteps, stepsExplaining } from './clock-steps.ts'
import {
  type LoggedLine,
  type LoggedSweeps,
  type LogsRead,
  logsSay,
  refusedBy,
  refusedConstraints,
  type RefusedWrite,
  type SettledDrop,
  type TickFailure,
  tickFailureLines,
} from './container-logs.ts'
import { localEngine } from './engine.ts'
import { type Expiry, expiryLateness, expiryOf } from './expiry.ts'
import { type Fault, type FaultLog, faultProblems, faultsForCheck, type Injected, inject, unexplainedStarts } from './faults.ts'
import type { Host } from './host.ts'
import { numberIn } from './json.ts'
import { healthTargets, isKill } from './kills.ts'
import type { Lab } from './lab.ts'
import { type CapacityMetrics, capacityMetrics, type DropMetrics, dropMetrics, humansOf, invalidity, type Signals } from './metrics.ts'
import { excusedByOutage, isRedisRestart, outageTasksOf } from './redis-restarts.ts'
import { admissionTimes, landedAt, landingInTheRoom } from './room-recovery.ts'
import { unread, writeRaw } from './output.ts'
import { pathProblems, type ProxyPath, readPath } from './proxy-path.ts'
import { runTrace, tracedSetup } from './trace.ts'
import {
  type ClockRecord,
  rawClockReadings,
  samplerEnd,
  startActivitySampler,
  startAofSampler,
  startClockSampler,
  startHealthProbe,
  type HealthProbe,
  startSlotSampler,
  stopOutcome,
  wallClockOnce,
} from './samplers.ts'
import { allSucceeded, cleaningUp } from './settle.ts'
import {
  apiOrigins,
  type ApiSettings,
  appOrigin,
  client,
  containers,
  defaultDatabaseConnections,
  type Defenses,
  dockerTime,
  freeSlotsOf,
  images,
  labActivitySampler,
  labAofSidecar,
  labRedisAddress,
  labClockSampler,
  labHealthProbe,
  labSlotSampler,
  readLoopDelays,
  readRunLogs,
  redisData,
  removeRunRedis,
  removeApps,
  type Routes,
  runRedisSettings,
  sessionKey,
  settleMs,
  startApis,
  startRedis,
  startToxiproxy,
  startWorkers,
  stoppedOf,
  systemStates,
  type Toxiproxy,
  untilRedisHas,
} from './system.ts'
import { labTemplate } from './template.ts'
import type { Timed } from './timed.ts'
import { toxiproxyLink } from './toxiproxy.ts'

export const postgresApproaches = ['naive', 'update', 'for_update', 'optimistic'] as const satisfies readonly Approach[]
export const approaches = [...postgresApproaches, 'redis', 'queue'] as const satisfies readonly Approach[]
export type LabApproach = (typeof approaches)[number]

export interface DropSettings extends ApiSettings {
  approach: LabApproach
  stock: number
  holdSeconds: number
  sellingSeconds: number
  admissionRate?: number
  solveTimes?: SolveTimes
  scriptSolveTimes?: SolveTimes
  sweepTickMs?: number
  fleet?: FleetPlan
  earlyShare?: number
}

interface LoadScript {
  script: 'drop.ts' | 'capacity.ts'
  size: number
  options?: readonly string[]
}

export interface FleetPlan {
  addresses: 20 | 1000
  swarmLeadMs?: number
}

export type Disturbance = ({ fault?: Exclude<Fault, 'postgres-slowed'>; proxied?: false } | { fault?: Fault; proxied: true }) & { faultAtMs?: number[] }

interface UndisturbedDrop {
  kind: 'drop'
  approach: LabApproach
  burst: number
  stock: number
  databaseConnections?: number
  admissionRate?: number
  admissionShare?: number
  sweepTickMs?: number
  defenses?: Defenses
  fleet?: FleetPlan
  earlyShare?: number
  lineOrder?: 'arrival'
  mutants?: readonly BotMutant[]
  slotSampler?: never
}

interface UnsampledDrop {
  kind: 'drop'
  approach: 'redis'
  burst: number
  stock: number
  databaseConnections?: never
  slotSampler: 'off'
  fault?: never
  proxied?: never
  faultAtMs?: never
  admissionRate?: never
  admissionShare?: never
  sweepTickMs?: never
  defenses?: never
  fleet?: never
  earlyShare?: never
  lineOrder?: never
  mutants?: never
}

export type DropPlan = (UndisturbedDrop & Disturbance) | UnsampledDrop

export function isDisturbed(plan: Plan): boolean {
  return plan.kind === 'drop' && (plan.fault !== undefined || plan.proxied === true)
}

export function disturbanceOf(plan: DropPlan): Disturbance {
  const times = plan.faultAtMs && { faultAtMs: plan.faultAtMs }
  if (plan.proxied) return { proxied: true, ...(plan.fault && { fault: plan.fault }), ...times }
  return { ...(plan.fault && { fault: plan.fault }), ...times }
}

export interface CapacityPlan {
  kind: 'capacity'
  approach: LabApproach
  rate: number
  databaseConnections?: number
}

export interface BalancerReading {
  instance: string
  failures: number
  checks: number
  markedOut: number
}

export interface Run {
  database: string
  dropId: number
  load: Timed
  startsAt: number
  slotLoad?: SlotLoad
  endedAt: number
  settledAt: number
  records: RequestRecord[]
  balancer: BalancerReading[]
  verdict: Verdict
  changes: string[]
  stopped: string[]
  restarted: string[]
  faultLog?: FaultLog
  path?: ProxyPath
  wallClock: ClockRecord
  tickFailures: TickFailure[]
  refusedWrites: RefusedWrite[]
  setup: DropSettings
  expiry: Expiry | null
  reconciler?: SettledDrop | string
}

export interface UncheckedCell {
  unchecked: true
  database: string
  load: Timed
  startsAt: number
  records: RequestRecord[]
  balancer: BalancerReading[]
  stopped: string[]
  restarted: string[]
  wallClock: ClockRecord
  tickFailures: TickFailure[]
  refusedWrites: RefusedWrite[]
  setup: DropSettings
  loadWalBytes: number | null
}

class FailedRun extends Error {}

export function failedWithLogs(error: unknown, logs: LogsRead, verdict?: Verdict, traceFailure?: unknown): FailedRun {
  const after = verdict ? ` after the checker's verdict (violations: ${String(verdict.violations.length)})` : ''
  const cause = traceFailure === undefined ? error : new AggregateError([error, traceFailure], 'the run failed, and keeping its trace failed too')
  return new FailedRun(`the run failed${after}, and ${logsSay(logs)}`, { cause })
}

const logLineWaitMs = 3000

export function loggedSettling({ workers }: LogsRead, dropId: number): boolean {
  return Object.values(workers).some((read) => typeof read !== 'string' && read.settledDrops.some((settled) => settled.dropId === dropId))
}

export function sweptSince({ workers }: LogsRead, at: number): boolean {
  return Object.values(workers).every((read) => typeof read !== 'string' && read.sweeps.some((sweeps) => dockerTime(sweeps.at) > at))
}

export async function untilLogged(read: () => Promise<LogsRead>, logged: (logs: LogsRead) => boolean, withinMs = logLineWaitMs): Promise<LogsRead> {
  const deadline = Date.now() + withinMs
  for (;;) {
    const logs = await read()
    if (logged(logs) || Date.now() >= deadline) return logs
    await sleep(250)
  }
}

export function readInFull(
  { workers, postgres }: LogsRead,
  redisDrop?: number,
): Pick<Run, 'tickFailures' | 'refusedWrites' | 'reconciler'> & {
  linesRead: Record<string, number>
  sweeps: Record<string, LoggedSweeps[]>
  checkpoints: LoggedLine[]
} {
  const read = Object.entries(workers).flatMap(([worker, part]) => (typeof part === 'string' ? [] : [{ worker, ...part }]))
  if (typeof postgres === 'string' || read.length < Object.keys(workers).length) throw new Error("the run can't be judged without every container's log")
  const lines = { ...Object.fromEntries(read.map(({ worker, linesRead }) => [worker, linesRead])), [containers.postgres]: postgres.linesRead }
  const silent = Object.entries(lines).flatMap(([container, count]) => (count === 0 ? [container] : []))
  if (silent.length > 0)
    throw new Error(
      `the run can't be judged, since ${silent.join(', ')} logged nothing, though a finished run's workers have always logged their start and Postgres the run's checkpoint`,
    )
  const fromLogs = {
    tickFailures: read.flatMap(({ tickFailures }) => tickFailures),
    refusedWrites: postgres.refusedWrites,
    linesRead: lines,
    sweeps: Object.fromEntries(read.map(({ worker, sweeps }) => [worker, sweeps])),
    checkpoints: postgres.checkpoints,
  }
  if (redisDrop === undefined) return fromLogs
  const reconciler = read.flatMap(({ settledDrops }) => settledDrops).find(({ dropId }) => dropId === redisDrop)
  return {
    ...fromLogs,
    reconciler: reconciler ?? `no worker logged how the slots of drop ${String(redisDrop)} settled within ${String(logLineWaitMs)} ms of the drop settling`,
  }
}

async function databaseNow(admin: string): Promise<Date> {
  const {
    rows: [read],
  } = await withClient(admin, (db) => db.query<{ now: Date }>('SELECT clock_timestamp() AS now'))
  if (!read) throw new Error('reading the database clock returned no row')
  return read.now
}

const apiInstances = 2
const workers = 2
export const leadSeconds = 15
export const roomLeadSeconds = 80
export const roomOpensSeconds = 60
const settleTimeoutMs = 5 * 60_000
const runPrefix = 'szechuan_run'
const capacityMs = capacityWindow.warmUpMs + capacityWindow.measuredMs
const vmTimeLimitMs = 5000

export async function clearRuns(admin: string): Promise<void> {
  const { rows: runs } = await withClient(admin, (db) =>
    db.query<{ datname: string }>('SELECT datname FROM pg_database WHERE starts_with(datname, $1)', [`${runPrefix}_`]),
  )
  for (const run of runs) await dropDatabase(admin, run.datname)
}

export async function dropRunDatabase(admin: string, experiment: string, database: string): Promise<void> {
  if ((await dropDatabase(admin, database)) === 'forced') {
    writeRaw(experiment, `${database}-forced-drop`, { database, reason: 'a connection was still open on the run database when it was dropped' })
  }
}

export async function createDrop(url: string, setup: DropSettings): Promise<{ id: number; startsAt: number; createdAt: number }> {
  const [lead, opensBefore] = setup.admissionRate === undefined ? [leadSeconds, 0] : [roomLeadSeconds, roomOpensSeconds]
  const {
    rows: [drop],
  } = await withClient(url, (db) =>
    db.query<{ id: string; starts_at: Date; created_at: Date }>(
      `WITH c AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS now),
       planned AS (SELECT c.now + make_interval(secs => $5) AS start, c.now AS created FROM c), created AS (
         INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds, admission_rate)
         SELECT 'lab', $1, $2, $6::int IS NOT NULL, start - make_interval(secs => $7), start,
           start + make_interval(secs => $3), $4, $6::int
         FROM planned
         RETURNING id, stock, approach, starts_at, created_at
       ), stock AS (
         INSERT INTO drop_stock (drop_id, available) SELECT id, stock FROM created WHERE approach <> 'redis'
       ), slots AS (
         INSERT INTO drop_slots (drop_id, slot) SELECT id, generate_series(1, stock) FROM created WHERE approach = 'redis'
       )
       SELECT id, starts_at, created_at FROM created`,
      [setup.stock, setup.approach, setup.sellingSeconds, setup.holdSeconds, lead, setup.admissionRate ?? null, opensBefore],
    ),
  )
  if (!drop) throw new Error('inserting the drop returned no row')
  return { id: Number(drop.id), startsAt: drop.starts_at.getTime(), createdAt: drop.created_at.getTime() }
}

async function settled(url: string, dropId: number): Promise<{ endedAt: number; settledAt: number }> {
  const deadline = Date.now() + settleTimeoutMs
  return withClient(url, async (db) => {
    for (;;) {
      const {
        rows: [drop],
      } = await db.query<{ ended_at: Date | null; settled_at: Date | null }>('SELECT ended_at, settled_at FROM drops WHERE id = $1', [dropId])
      if (drop?.ended_at && drop.settled_at) return { endedAt: drop.ended_at.getTime(), settledAt: drop.settled_at.getTime() }
      if (Date.now() > deadline) throw new Error(`drop ${String(dropId)} did not settle within ${String(settleTimeoutMs / 60_000)} minutes`)
      await sleep(500)
    }
  })
}

function requireHumans(buyers: number): void {
  if (buyers > humans) throw new Error(`the run needs ${String(buyers)} buyers and the lab template holds ${String(humans)} humans`)
}

export function dropPlan(approach: LabApproach, burst: number, stock: number, databaseConnections?: number): UndisturbedDrop & { mutants?: never } {
  requireHumans(burstBuyers(burst))
  return { kind: 'drop', approach, burst, stock, ...(databaseConnections !== undefined && { databaseConnections }) }
}

export function unsampledRedisDrop(burst: number, stock: number): UnsampledDrop {
  return { kind: 'drop', approach: 'redis', burst, stock, slotSampler: 'off' }
}

export function samplesSlots(plan: DropPlan | CapacityPlan): boolean {
  return plan.kind === 'drop' && plan.approach === 'redis' && plan.slotSampler !== 'off'
}

export function capacityPlan(approach: LabApproach, rate: number, databaseConnections?: number): CapacityPlan {
  requireHumans(constantCount(rate, capacityMs))
  return { kind: 'capacity', approach, rate, ...(databaseConnections !== undefined && { databaseConnections }) }
}

export interface ClusterCounters {
  wal: unknown
  checkpointer: unknown
  slru: unknown
  postgres_started_at: unknown
}

function clusterCounters(admin: string): Promise<ClusterCounters | undefined | string> {
  return withClient(admin, (db) =>
    db.query<ClusterCounters>(
      'SELECT (SELECT row_to_json(w) FROM pg_stat_wal w) AS wal, (SELECT row_to_json(c) FROM pg_stat_checkpointer c) AS checkpointer, (SELECT json_agg(s) FROM pg_stat_slru s) AS slru, pg_postmaster_start_time() AS postgres_started_at',
    ),
  ).then(({ rows: [counters] }) => counters, unread)
}

const resettableViews = ['wal', 'checkpointer'] as const

export function countersComparable(before: ClusterCounters | undefined | string, after: ClusterCounters | undefined | string): boolean {
  if (typeof before !== 'object' || typeof after !== 'object') return false
  const { postgres_started_at: startedBefore } = before
  const { postgres_started_at: startedAfter } = after
  if (!(startedBefore instanceof Date) || !(startedAfter instanceof Date) || startedBefore.getTime() !== startedAfter.getTime()) return false
  return resettableViews.every((view) => {
    const [was, is] = [fields(before[view]), fields(after[view])]
    if (!was || !is || was.stats_reset !== is.stats_reset) return false
    return Object.entries(is).every(([name, value]) => {
      const earlier = was[name]
      return typeof value !== 'number' || (typeof earlier === 'number' && value >= earlier)
    })
  })
}

async function settleWithCounters(admin: string) {
  const before = await clusterCounters(admin)
  await sleep(settleMs)
  return { before, after: await clusterCounters(admin) }
}

function stoppedOnce(stop: () => Promise<void>): () => Promise<string> {
  let stopping: Promise<string> | undefined
  return () => (stopping ??= stopOutcome(stop()))
}

function recorded(samples: readonly SlotSample[]) {
  return samples.map(({ at, free, pending }) => ({ at, free: [...free], pending: [...pending] }))
}

async function generate(
  host: Host,
  clientVcpus: readonly number[],
  { script, size, options = [] }: LoadScript,
  dropId: number,
): Promise<PromiseSettledResult<string>[]> {
  const shards = clientVcpus.map((cpu, index) =>
    client(host, String(cpu), images.loadgen, [
      'node',
      `src/${script}`,
      apiOrigins(apiInstances),
      String(dropId),
      String(size),
      `${String(index)}/${String(clientVcpus.length)}`,
      sessionKey,
      ...options,
    ]),
  )
  return Promise.allSettled(shards)
}

function shardsFailed(failures: readonly unknown[]): AggregateError {
  return new AggregateError(failures, `${String(failures.length)} generator shards failed: ${failures.map(String).join('; ')}`)
}

const apiAt = new Map(Array.from({ length: apiInstances }, (_, index) => [appOrigin('api', index + 1), containers.api(index + 1)]))

export function generatorOutputs(outputs: readonly PromiseSettledResult<string>[]): {
  records: RequestRecord[]
  balancer: BalancerReading[]
  signedUp: ReadonlyMap<number, string>
  failures: unknown[]
} {
  const records: RequestRecord[] = []
  const signedUp = new Map<number, string>()
  const balancer = new Map<string, BalancerReading>()
  const failures: unknown[] = []
  for (const output of outputs) {
    if (output.status === 'rejected') {
      failures.push(output.reason)
      continue
    }
    try {
      const shard = parseShardOutput(output.value)
      const counted = [...apiAt].map(([origin, instance]) => {
        const counts = shard.balancer.find((entry) => entry.origin === origin)
        if (!counts) throw new Error(`the generator printed no balancer's counts for ${instance}`)
        return { ...counts, instance }
      })
      for (const record of shard.records) records.push(record)
      for (const { buyer, accountId } of shard.signedUp) signedUp.set(buyer, accountId)
      for (const { instance, failures: failed, checks, markedOut } of counted) {
        const sum = balancer.get(instance) ?? { instance, failures: 0, checks: 0, markedOut: 0 }
        balancer.set(instance, { instance, failures: sum.failures + failed, checks: sum.checks + checks, markedOut: sum.markedOut + markedOut })
      }
    } catch (error) {
      failures.push(error)
    }
  }
  return { records, balancer: [...balancer.values()], signedUp, failures }
}

export function needsRedis(setup: Pick<DropSettings, 'approach' | 'admissionRate' | 'defenses'>): boolean {
  return setup.approach === 'redis' || setup.admissionRate !== undefined || setup.defenses?.limits === true
}

export function routesOf(setup: Pick<DropSettings, 'approach' | 'admissionRate' | 'defenses'>, proxied: boolean): Routes {
  return { postgres: proxied ? 'proxied' : 'direct', ...(needsRedis(setup) && { redisAddress: labRedisAddress }) }
}

export async function disturbed(
  host: Host,
  cpus: { system: string; clients: string },
  disturbance: Disturbance,
  setup: Pick<DropSettings, 'approach' | 'admissionRate'>,
): Promise<{ toxiproxy: Toxiproxy | undefined; injected: Injected | undefined }> {
  const fromDocker = async (fault: Exclude<Fault, 'postgres-slowed'> | undefined): Promise<Injected | undefined> => {
    if (fault === undefined) return undefined
    if (isRedisRestart(fault) && !needsRedis(setup)) throw new Error(`${fault} needs a run with a Redis of its own, a redis run or a room drop`)
    const engine = await localEngine(host)
    if (!isRedisRestart(fault)) {
      const targets = healthTargets(fault, setup.approach, workers)
      let started: HealthProbe | undefined
      const startHealth = () => (started = startHealthProbe(labHealthProbe, cpus.clients, targets))
      return { fault, engine, watched: targets.map(({ name }) => name), startHealth, health: () => started }
    }
    return { fault, engine, aof: startAofSampler(labAofSidecar, cpus.system, labRedisAddress) }
  }
  if (!disturbance.proxied) return { toxiproxy: undefined, injected: await fromDocker(disturbance.fault) }
  const toxiproxy = await startToxiproxy(host, cpus.system)
  const { fault } = disturbance
  return { toxiproxy, injected: fault === 'postgres-slowed' ? { fault, link: toxiproxyLink(toxiproxy.api, toxiproxy.url) } : await fromDocker(fault) }
}

function run(
  host: Host,
  lab: Lab,
  experiment: string,
  setup: DropSettings,
  generator: LoadScript,
  databaseConnections: number,
  sampled: boolean,
  checked: true,
  disturbance?: Disturbance,
): Promise<Run>
function run(
  host: Host,
  lab: Lab,
  experiment: string,
  setup: DropSettings,
  generator: LoadScript,
  databaseConnections: number,
  sampled: boolean,
  checked: false,
): Promise<UncheckedCell>
async function run(
  host: Host,
  lab: Lab,
  experiment: string,
  setup: DropSettings,
  generator: LoadScript,
  databaseConnections: number,
  sampled: boolean,
  checked: boolean,
  disturbance: Disturbance = {},
): Promise<Run | UncheckedCell> {
  const { clientVcpus, cpusets } = lab.split
  const template = await labTemplate(lab.admin)
  const database = uniqueDatabaseName(runPrefix)
  const url = databaseUrl(lab.admin, database)
  const changes = async () => {
    const { rows } = await withClient(url, (db) =>
      db.query<{ data: string }>("SELECT data FROM pg_logical_slot_peek_changes($1, NULL, NULL, 'include-xids', '1', 'include-timestamp', '1')", [database]),
    )
    return rows.map((row) => row.data)
  }
  const redisRun = setup.approach === 'redis'
  let kept: object = {}
  const keep = (measured: object) => {
    kept = { ...kept, ...measured }
    writeRaw(experiment, database, {
      commit: lab.commit,
      cpusets,
      setup,
      generator,
      databaseConnections,
      ...(!checked && { unchecked: true }),
      ...(redisRun && { slotSampler: sampled ? 'on' : 'off' }),
      ...disturbance,
      ...kept,
    })
  }
  const startActivity = setup.traced ? () => startActivitySampler(labActivitySampler, database, cpusets.clients) : undefined
  const trace = runTrace(startActivity, () => readLoopDelays(host, apiInstances))
  const capacityRun = generator.script === 'capacity.ts'
  const logsFrom = (await databaseNow(lab.admin)).toISOString()
  const runLogs = () => readRunLogs(host, workers, logsFrom)
  const body = async (): Promise<Run | UncheckedCell> => {
    await createDatabase(lab.admin, database, template)
    await withClient(url, (db) => db.query('CHECKPOINT'))
    const settle = capacityRun ? await settleWithCounters(lab.admin) : undefined
    if (needsRedis(setup)) await startRedis(host, cpusets.system, runRedisSettings, redisData)
    const { toxiproxy, injected } = await disturbed(host, cpusets, disturbance, setup)
    const routes = routesOf(setup, toxiproxy !== undefined)
    const aofRecord = () => (injected && 'aof' in injected ? { aof: { records: injected.aof.records, failure: injected.aof.failure() ?? null } } : {})
    const healthRecord = () => {
      const probe = injected && 'health' in injected ? injected.health() : undefined
      return probe ? { health: { samples: probe.samples, failure: probe.failure() ?? null } } : {}
    }
    await allSucceeded([
      startApis(host, apiInstances, database, cpusets.system, databaseConnections, routes, setup),
      startWorkers(host, workers, database, cpusets.system, routes, setup.sweepTickMs),
    ])
    const drop = await createDrop(url, setup)
    if (redisRun) await untilRedisHas(host, redisKeysOf(drop.id).ready)
    const slotLoad = redisRun ? { dropCreatedAt: drop.createdAt, readyBy: (await databaseNow(lab.admin)).getTime() } : undefined
    const dropFields = { dropId: drop.id, startsAt: drop.startsAt, ...(slotLoad && { slotLoad }) }
    if (checked) await createChangeSlot(url, database)
    const sampler = sampled ? startSlotSampler(labSlotSampler, drop.id, cpusets.system, labRedisAddress) : undefined
    const stopSampler = sampler ? stoppedOnce(() => sampler.stop()) : () => Promise.resolve(undefined)
    trace.start()
    const clock = startClockSampler(labClockSampler, cpusets.system)
    const wallClockUntil = wallClockOnce(clock, drop.startsAt)
    const vmTime = () =>
      Promise.race([
        databaseNow(lab.admin).then((now) => now.getTime()),
        sleep(vmTimeLimitMs).then(() => Promise.reject(new Error(`the database did not answer within ${String(vmTimeLimitMs)} ms`))),
      ])
    const slotsRecord = async (freeSlots: number[] | string) => {
      const stop = await stopSampler()
      return {
        freeSlots,
        samples: sampler && recorded(sampler.samples),
        sampler: stop === undefined ? undefined : samplerEnd(stop, sampler?.failure()),
        firstRejected: sampler?.firstRejected(),
      }
    }
    const beforeLoad = await clusterCounters(lab.admin)
    const loadStartedAt = Date.now()
    const backendsAtWindowEnd = capacityRun ? clientBackendsAt(lab.admin, database, drop.startsAt + capacityMs) : undefined
    const injecting = injected && inject(lab.admin, { database, ...drop }, injected, setup.approach, disturbance.faultAtMs)
    const generating = generate(host, clientVcpus, generator, drop.id).then((outputs) => ({ outputs, endedAt: Date.now() }))
    const pathing = toxiproxy && readPath(lab.admin, database, toxiproxy.address, drop.startsAt, generating)
    const { outputs, endedAt: loadEndedAt } = await generating.finally(() => injecting)
    const load = { startedAt: loadStartedAt, endedAt: loadEndedAt }
    const faultLog = await injecting
    const path = await pathing
    const { records, balancer, signedUp, failures } = generatorOutputs(outputs)
    const containerProblems = async () => {
      const states = await systemStates(host)
      return { stopped: stoppedOf(states), restarted: unexplainedStarts(states, drop.createdAt, faultLog) }
    }
    const afterLoad = await clusterCounters(lab.admin)
    const comparable = countersComparable(beforeLoad, afterLoad)
    const counters = capacityRun
      ? { settle, load: { before: beforeLoad, after: afterLoad, comparable, clientBackends: await backendsAtWindowEnd } }
      : { load: { before: beforeLoad, after: afterLoad, comparable } }
    keep({ ...dropFields, load, records, balancer, counters, faultLog, path })
    if (!checked) {
      if (failures.length > 0) {
        keep(await trace.record(load))
        throw shardsFailed(failures)
      }
      const [, clockRun] = await Promise.all([stopSampler(), wallClockUntil(vmTime), trace.stop()])
      const { linesRead, sweeps, checkpoints, ...fromLogs } = readInFull(await runLogs())
      const cell: UncheckedCell = {
        unchecked: true,
        database,
        load,
        startsAt: drop.startsAt,
        records,
        balancer,
        ...(await containerProblems()),
        wallClock: clockRun,
        ...fromLogs,
        setup,
        loadWalBytes: comparable ? numberIn(afterLoad, 'wal', 'wal_bytes') - numberIn(beforeLoad, 'wal', 'wal_bytes') : null,
      }
      keep({
        ...dropFields,
        ...cell,
        linesRead,
        sweeps,
        checkpoints,
        counters,
        wallClockReadings: rawClockReadings(clock.readings),
        ...(await trace.record(load)),
      })
      return cell
    }
    let verdict: Verdict | undefined
    let logs: LogsRead | undefined
    try {
      if (failures.length > 0) throw shardsFailed(failures)
      const { endedAt, settledAt } = await settled(url, drop.id)
      const told = toldFrom(records, (buyer) => signedUp.get(buyer) ?? labBuyer(buyer).accountId)
      const [, clockRun] = await Promise.all([stopSampler(), wallClockUntil(() => Promise.resolve(settledAt)), trace.stop()])
      const freeSlots = redisRun ? await freeSlotsOf(host, drop.id) : undefined
      verdict = await checkRun({
        databaseUrl: url,
        changeSlot: database,
        dropId: drop.id,
        told,
        ...(freeSlots !== undefined && {
          redis: {
            freeSlots,
            sampling: sampler ? { from: drop.startsAt, to: settledAt, samples: sampler.samples } : null,
            ...faultsForCheck(faultLog),
          },
        }),
      })
      const sweepRun = setup.sweepTickMs !== undefined
      logs = await untilLogged(runLogs, (read) => (!redisRun || loggedSettling(read, drop.id)) && (!sweepRun || sweptSince(read, settledAt)))
      const { linesRead, sweeps, checkpoints, ...fromLogs } = readInFull(logs, redisRun ? drop.id : undefined)
      const done = {
        database,
        ...dropFields,
        load,
        endedAt,
        settledAt,
        records,
        balancer,
        verdict,
        changes: await changes(),
        ...(await containerProblems()),
        ...(faultLog && { faultLog }),
        ...(path && { path }),
        wallClock: clockRun,
        ...fromLogs,
        setup,
        expiry: sweepRun ? expiryOf(await expiryLateness(url, drop.id), sweeps, { startedAt: drop.startsAt, endedAt: settledAt }) : null,
      }
      keep({
        ...done,
        linesRead,
        sweeps,
        checkpoints,
        counters,
        wallClockReadings: rawClockReadings(clock.readings),
        ...(freeSlots !== undefined && { slots: await slotsRecord(freeSlots) }),
        ...aofRecord(),
        ...healthRecord(),
        ...(await trace.record(load)),
      })
      return done
    } catch (error) {
      const [, clockRun] = await Promise.all([stopSampler(), wallClockUntil(vmTime), trace.stop()])
      const freeSlots = redisRun ? await freeSlotsOf(host, drop.id).catch(unread) : undefined
      const { stopped, restarted } = await containerProblems().catch((reason: unknown) => ({ stopped: unread(reason), restarted: unread(reason) }))
      logs ??= await runLogs()
      keep({
        ...dropFields,
        load,
        records,
        balancer,
        verdict,
        changes: await changes().catch(unread),
        stopped,
        restarted,
        logs,
        counters,
        faultLog,
        path,
        wallClock: clockRun,
        wallClockReadings: rawClockReadings(clock.readings),
        ...(freeSlots !== undefined && { slots: await slotsRecord(freeSlots) }),
        ...aofRecord(),
        ...healthRecord(),
        ...(await trace.record(load)),
        failure: String(error),
      })
      throw failedWithLogs(error, logs, verdict)
    }
  }
  return cleaningUp(
    () =>
      body().catch(async (error: unknown) => {
        if (error instanceof FailedRun) throw error
        let traceFailure: unknown
        if (setup.traced) {
          try {
            keep({ ...(await trace.record(undefined)), failure: String(error) })
          } catch (failure) {
            traceFailure = failure
          }
        }
        throw failedWithLogs(error, await runLogs(), undefined, traceFailure)
      }),
    [...containersAfter(host, setup, disturbance), () => dropRunDatabase(lab.admin, experiment, database), () => clearRuns(lab.admin)],
  )
}

export function containersAfter(host: Host, setup: DropSettings, disturbance: Disturbance): (() => Promise<unknown>)[] {
  return [
    () => removeApps(host),
    () => host.docker(['rm', '-f', containers.clockSampler]),
    ...(setup.traced ? [() => host.docker(['rm', '-f', containers.activitySampler])] : []),
    ...(needsRedis(setup) ? [() => removeRunRedis(host)] : []),
    ...(disturbance.proxied ? [() => host.docker(['rm', '-f', containers.toxiproxy])] : []),
    ...(disturbance.fault !== undefined && isKill(disturbance.fault) ? [() => host.docker(['rm', '-f', containers.healthProbe])] : []),
  ]
}

export function sharesCapacity(plan: Plan): plan is DropPlan & { admissionShare: number } {
  return plan.kind === 'drop' && plan.admissionShare !== undefined
}

export function isRoomPlan(plan: Plan): plan is DropPlan & ({ admissionShare: number } | { admissionRate: number }) {
  return sharesCapacity(plan) || (plan.kind === 'drop' && plan.admissionRate !== undefined)
}

export function dropSetup(plan: DropPlan): DropSettings {
  return {
    approach: plan.approach,
    stock: plan.stock,
    holdSeconds: 10,
    sellingSeconds: 120,
    ...(plan.admissionRate !== undefined && { admissionRate: plan.admissionRate, solveTimes: phoneSolveTimes, ...(plan.fleet && { scriptSolveTimes }) }),
    ...(plan.sweepTickMs !== undefined && { sweepTickMs: plan.sweepTickMs }),
    ...(plan.defenses !== undefined && { defenses: plan.defenses }),
    ...(plan.fleet !== undefined && { fleet: plan.fleet }),
    ...(plan.earlyShare !== undefined && { earlyShare: plan.earlyShare }),
    ...(plan.lineOrder !== undefined && { lineOrder: plan.lineOrder }),
    ...(plan.mutants !== undefined && { mutants: plan.mutants }),
  }
}

export function generatorOptions({ fleet, defenses, earlyShare }: Pick<DropSettings, 'fleet' | 'defenses' | 'earlyShare'>): string[] {
  return [
    ...(fleet ? ['--fleet', `${String(fleet.addresses)}${defenses?.limits ? ':signup' : ''}`] : []),
    ...(fleet?.swarmLeadMs === undefined ? [] : ['--swarm-lead-ms', String(fleet.swarmLeadMs)]),
    ...(earlyShare === undefined ? [] : ['--early-share', String(earlyShare)]),
  ]
}

export function roomFieldsRefusal(plan: DropPlan): string | undefined {
  if (isRoomPlan(plan)) {
    if (plan.fleet?.swarmLeadMs !== undefined) return 'only a plan without a room has a swarm that presses buy before the start (swarmLeadMs)'
    return plan.earlyShare === undefined ? 'a room plan states the share of its humans who arrive before the start (earlyShare)' : undefined
  }
  if (plan.earlyShare !== undefined) return 'only a room plan has humans who arrive before the start (earlyShare)'
  if (plan.lineOrder !== undefined) return 'only a room plan has a line to put in arrival order (lineOrder)'
  return undefined
}

export function planRefusal(plan: Plan): string | undefined {
  if (plan.kind !== 'drop') return undefined
  const lead = plan.fleet?.swarmLeadMs
  return roomFieldsRefusal(plan) ?? (lead === undefined ? undefined : swarmLeadRefusal(lead))
}

async function dropRun(host: Host, lab: Lab, experiment: string, plan: DropPlan, traced: boolean): Promise<{ run: Run; metrics: DropMetrics }> {
  if (sharesCapacity(plan) && plan.admissionRate === undefined) throw new Error('a room plan runs only once its share of capacity is a rate')
  const misplaced = planRefusal(plan)
  if (misplaced) throw new Error(misplaced)
  const setup = tracedSetup(dropSetup(plan), traced)
  const done = await run(
    host,
    lab,
    experiment,
    setup,
    { script: 'drop.ts', size: plan.burst, options: generatorOptions(setup) },
    databaseConnectionsOf(plan),
    samplesSlots(plan),
    true,
    disturbanceOf(plan),
  )
  return { run: done, metrics: dropMetrics(done.records, done.startsAt, done.verdict.soldOutAt?.getTime() ?? null, done.endedAt) }
}

async function capacityCell(host: Host, lab: Lab, experiment: string, plan: CapacityPlan, traced: boolean): Promise<{ run: Run; metrics: CapacityMetrics }> {
  const done = await run(
    host,
    lab,
    experiment,
    tracedSetup(capacitySetup(plan.approach, plan.rate), traced),
    { script: 'capacity.ts', size: plan.rate },
    databaseConnectionsOf(plan),
    samplesSlots(plan),
    true,
  )
  return { run: done, metrics: capacityMetrics(done.records, done.startsAt, plan.rate) }
}

function capacitySetup(approach: LabApproach, rate: number): DropSettings {
  return { approach, stock: Math.ceil((1.2 * rate * capacityMs) / 1000), holdSeconds: 30, sellingSeconds: (capacityMs + requestTimeoutMs) / 1000 }
}

export async function uncheckedCapacityCell(
  host: Host,
  lab: Lab,
  experiment: string,
  plan: CapacityPlan,
): Promise<{ cell: UncheckedCell; metrics: CapacityMetrics }> {
  const cell = await run(
    host,
    lab,
    experiment,
    capacitySetup(plan.approach, plan.rate),
    { script: 'capacity.ts', size: plan.rate },
    databaseConnectionsOf(plan),
    false,
    false,
  )
  return { cell, metrics: capacityMetrics(cell.records, cell.startsAt, plan.rate) }
}

export function uncheckedProblems(cell: UncheckedCell, metrics: Signals): string[] {
  const refused = refusedBy(refusedConstraints(cell.refusedWrites))
  return [...verdictFreeProblems(cell, metrics), ...(refused === undefined ? [] : [refused])]
}

function containerLines({ stopped, restarted }: Pick<Run, 'stopped' | 'restarted'>): string[] {
  return [...stopped.map((state) => `container ${state}`), ...restarted.map((start) => `container ${start}`)]
}

export type Plan = DropPlan | CapacityPlan
export type UnmutatedDrop = DropPlan & { mutants?: never }
export type UnmutatedPlan = UnmutatedDrop | CapacityPlan

export type Measured = { kind: 'drop'; metrics: DropMetrics } | { kind: 'capacity'; metrics: CapacityMetrics }

export type Outcome = Measured & { run: Run }

export async function runPlan(host: Host, lab: Lab, experiment: string, plan: Plan, traced = false): Promise<Outcome> {
  return plan.kind === 'drop'
    ? { kind: 'drop', ...(await dropRun(host, lab, experiment, plan, traced)) }
    : { kind: 'capacity', ...(await capacityCell(host, lab, experiment, plan, traced)) }
}

export function databaseConnectionsOf(plan: Plan): number {
  return plan.databaseConnections ?? defaultDatabaseConnections
}

const naiveRaces: readonly Violation['invariant'][] = ['I1', 'I2']

export function verdictAsExpected(plan: Plan, { verdict, wallClock }: Pick<Run, 'verdict' | 'wallClock'>): boolean {
  const violations = verdict.violations.filter((violation) => stepsExplaining(violation, wallClock.steps).length === 0)
  if (plan.approach !== 'naive') return violations.length === 0
  const racesOnly = violations.every(({ invariant }) => naiveRaces.includes(invariant))
  return racesOnly && (verdict.maxOversell > 0 || databaseConnectionsOf(plan) < defaultDatabaseConnections || isRoomPlan(plan))
}

export interface JudgedVerdict {
  verdictAsExpected: boolean
  refusedConstraints: string[]
}

export function judgedVerdict(plan: Plan, run: Pick<Run, 'verdict' | 'wallClock' | 'refusedWrites'>): JudgedVerdict {
  return { verdictAsExpected: verdictAsExpected(plan, run), refusedConstraints: refusedConstraints(run.refusedWrites) }
}

export function wrongBecause(judged: JudgedVerdict): string[] {
  return [refusedBy(judged.refusedConstraints), judged.verdictAsExpected ? undefined : "it gave a verdict that isn't its approach's"].filter(
    (reason) => reason !== undefined,
  )
}

const firstReported = 20

export type ReportedVerdict = Omit<Verdict, 'violations'> & { violations: number; firstViolations: Verdict['violations'] }

export function reportedVerdict({ violations, ...verdict }: Verdict): ReportedVerdict {
  return { ...verdict, violations: violations.length, firstViolations: violations.slice(0, firstReported) }
}

export interface ReportedExplained {
  explained: number
  firstExplained: ExplainedViolation[]
}

export function reportedExplained(explained: readonly ExplainedViolation[]): ReportedExplained {
  return { explained: explained.length, firstExplained: explained.slice(0, firstReported) }
}

export interface SlotLoad {
  dropCreatedAt: number
  readyBy: number
}

function slotLoadProblems({ readyBy }: SlotLoad, startsAt: number): string[] {
  if (readyBy <= startsAt - openingMarginMs) return []
  return [
    `the slots weren't ready ${String(openingMarginMs)} ms before the start (ready by ${String(readyBy - startsAt)} ms from it), so the reconciler may compare inside the load`,
  ]
}

type JudgedWithoutVerdict = Pick<Run, 'startsAt' | 'stopped' | 'restarted' | 'tickFailures' | 'balancer' | 'setup'> &
  Partial<Pick<Run, 'slotLoad' | 'faultLog' | 'path'>>

function balancerProblems(balancer: readonly BalancerReading[], faultLog: FaultLog | undefined): string[] {
  const victims = new Set(faultLog?.downtimes.map(({ container }) => container))
  return balancer
    .filter(({ instance, markedOut }) => markedOut > 0 && !victims.has(instance))
    .map(
      ({ instance, failures, checks, markedOut }) =>
        `the client's balancer marked ${instance} out though no fault took it down (marked out ${String(markedOut)}, failures ${String(failures)}, health checks ${String(checks)})`,
    )
}

function verdictFreeProblems(run: JudgedWithoutVerdict, metrics: Signals): string[] {
  const excused = excusedByOutage(run.faultLog?.outage ?? null, run.tickFailures, outageTasksOf(run.setup))
  return [
    ...invalidity(metrics, { faultRun: run.faultLog !== undefined }),
    ...(run.slotLoad ? slotLoadProblems(run.slotLoad, run.startsAt) : []),
    ...containerLines(run),
    ...(run.faultLog ? faultProblems(run.faultLog) : []),
    ...balancerProblems(run.balancer, run.faultLog),
    ...(run.path ? pathProblems(run.path) : []),
    ...tickFailureLines(run.tickFailures.filter((failure) => !excused.includes(failure))),
  ]
}

function expiryProblems({ setup: { sweepTickMs }, expiry }: Pick<Run, 'setup' | 'expiry'>): string[] {
  if (sweepTickMs === undefined) return []
  if (!expiry) return [`the run swept every ${String(sweepTickMs)} ms but read no expiry`]
  const { lateness, released, workers } = expiry
  if (lateness.count === 0) return [`no hold expired, so the run measured no lateness at a ${String(sweepTickMs)} ms sweep`]
  return [
    ...(released === lateness.count
      ? []
      : [
          `the workers logged ${String(released)} holds swept where Postgres has ${String(lateness.count)} expired, so their lines can't be read as the run's sweeps`,
        ]),
    ...Object.entries(workers).flatMap(([worker, cost]) => (cost ? [] : [`${worker} logged no sweeps during the drop`])),
  ]
}

function roomLandingProblems({ setup, faultLog, records }: Pick<Run, 'setup' | 'faultLog' | 'records'>): string[] {
  if (setup.admissionRate === undefined || !faultLog || faultLog.fault === 'postgres-slowed') return []
  const landed = landedAt(faultLog)
  return landed === null ? [] : landingInTheRoom(admissionTimes(humansOf(records)), landed, faultLog.fault === 'redis-wiped')
}

export function problems(
  run: Pick<
    Run,
    | 'startsAt'
    | 'slotLoad'
    | 'stopped'
    | 'restarted'
    | 'verdict'
    | 'faultLog'
    | 'path'
    | 'wallClock'
    | 'tickFailures'
    | 'balancer'
    | 'setup'
    | 'records'
    | 'expiry'
  >,
  metrics: Signals,
): string[] {
  const { sparseSampling } = run.verdict
  return [
    ...verdictFreeProblems(run, metrics),
    ...roomLandingProblems(run),
    ...expiryProblems(run),
    ...(sparseSampling ? [sparseSampling] : []),
    ...coincidences(explainedBySteps(run.verdict, run.wallClock.steps)),
  ]
}

export interface ReportedLogs {
  tickFailures: number
  firstTickFailures: TickFailure[]
  refusedWrites: number
  firstRefusedWrites: RefusedWrite[]
}

export function reportedLogs({ tickFailures, refusedWrites }: Pick<Run, 'tickFailures' | 'refusedWrites'>): ReportedLogs {
  return {
    tickFailures: tickFailures.length,
    firstTickFailures: tickFailures.slice(0, firstReported),
    refusedWrites: refusedWrites.length,
    firstRefusedWrites: refusedWrites.slice(0, firstReported),
  }
}
