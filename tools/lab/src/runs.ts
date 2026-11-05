import { setTimeout as sleep } from 'node:timers/promises'
import { createDatabase, databaseUrl, dropDatabase, uniqueDatabaseName, withClient } from '@szechuan/db'
import { type Approach, checkRun, createChangeSlot, redisKeysOf, type SlotSample, type Verdict, type Violation } from '@szechuan/invariants'
import { burstBuyers, capacityWindow, constantCount, humans, labBuyer, parseRecords, type RequestRecord, requestTimeoutMs, toldFrom } from '@szechuan/loadgen'
import { localEngine } from './engine.ts'
import { type Fault, type FaultLog, faultProblems, inject, unexplainedStarts } from './faults.ts'
import type { Host } from './host.ts'
import type { Lab } from './lab.ts'
import { type CapacityMetrics, capacityMetrics, type DropMetrics, dropMetrics, invalidity, type Signals } from './metrics.ts'
import { writeRaw } from './output.ts'
import { startSlotSampler } from './samplers.ts'
import { allSucceeded, cleaningUp } from './settle.ts'
import {
  apiOrigins,
  client,
  containers,
  defaultDatabaseConnections,
  freeSlotsOf,
  images,
  labSlotSampler,
  removeApps,
  runRedisSettings,
  sessionKey,
  settleMs,
  startApis,
  startRedis,
  startWorkers,
  stoppedOf,
  systemStates,
  untilRedisHas,
} from './system.ts'
import { labTemplate } from './template.ts'
import type { Timed } from './timed.ts'

export const postgresApproaches = ['naive', 'update', 'for_update', 'optimistic'] as const satisfies readonly Approach[]
export const approaches = [...postgresApproaches, 'redis', 'queue'] as const satisfies readonly Approach[]
export type LabApproach = (typeof approaches)[number]

export interface DropSettings {
  approach: LabApproach
  stock: number
  holdSeconds: number
  sellingSeconds: number
}

interface LoadScript {
  script: 'drop.ts' | 'capacity.ts'
  size: number
}

export interface DropPlan {
  kind: 'drop'
  approach: LabApproach
  burst: number
  stock: number
  databaseConnections?: number
  fault?: Fault
}

export interface CapacityPlan {
  kind: 'capacity'
  approach: LabApproach
  rate: number
  databaseConnections?: number
}

export interface Run {
  database: string
  dropId: number
  load: Timed
  startsAt: number
  endedAt: number
  settledAt: number
  records: RequestRecord[]
  verdict: Verdict
  changes: string[]
  stopped: string[]
  restarted: string[]
  faultLog?: FaultLog
}

const apiInstances = 2
const workers = 2
const leadSeconds = 15
const settleTimeoutMs = 5 * 60_000
const runPrefix = 'szechuan_run'
const capacityMs = capacityWindow.warmUpMs + capacityWindow.measuredMs

export async function clearRuns(admin: string): Promise<void> {
  const { rows: runs } = await withClient(admin, (db) =>
    db.query<{ datname: string }>('SELECT datname FROM pg_database WHERE starts_with(datname, $1)', [`${runPrefix}_`]),
  )
  for (const run of runs) await dropDatabase(admin, run.datname)
}

export async function createDrop(url: string, setup: DropSettings): Promise<{ id: number; startsAt: number; createdAt: number }> {
  const {
    rows: [drop],
  } = await withClient(url, (db) =>
    db.query<{ id: string; starts_at: Date; created_at: Date }>(
      `WITH created AS (
         INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds)
         SELECT 'lab', $1, $2, false, start, start, start + make_interval(secs => $3), $4
         FROM (SELECT date_trunc('milliseconds', clock_timestamp()) + make_interval(secs => $5) AS start) planned
         RETURNING id, stock, approach, starts_at, created_at
       ), stock AS (
         INSERT INTO drop_stock (drop_id, available) SELECT id, stock FROM created WHERE approach <> 'redis'
       ), slots AS (
         INSERT INTO drop_slots (drop_id, slot) SELECT id, generate_series(1, stock) FROM created WHERE approach = 'redis'
       )
       SELECT id, starts_at, created_at FROM created`,
      [setup.stock, setup.approach, setup.sellingSeconds, setup.holdSeconds, leadSeconds],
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

export function dropPlan(approach: LabApproach, burst: number, stock: number, databaseConnections?: number): DropPlan {
  requireHumans(burstBuyers(burst))
  return { kind: 'drop', approach, burst, stock, ...(databaseConnections !== undefined && { databaseConnections }) }
}

export function capacityPlan(approach: LabApproach, rate: number, databaseConnections?: number): CapacityPlan {
  requireHumans(constantCount(rate, capacityMs))
  return { kind: 'capacity', approach, rate, ...(databaseConnections !== undefined && { databaseConnections }) }
}

interface ClusterCounters {
  wal: unknown
  checkpointer: unknown
  slru: unknown
}

const unread = (reason: unknown) => `could not be read: ${String(reason)}`

function clusterCounters(admin: string): Promise<ClusterCounters | undefined | string> {
  return withClient(admin, (db) =>
    db.query<ClusterCounters>(
      'SELECT (SELECT row_to_json(w) FROM pg_stat_wal w) AS wal, (SELECT row_to_json(c) FROM pg_stat_checkpointer c) AS checkpointer, (SELECT json_agg(s) FROM pg_stat_slru s) AS slru',
    ),
  ).then(({ rows: [counters] }) => counters, unread)
}

export function clientBackendsAt(admin: string, database: string, at: number): Promise<number | undefined | string> {
  return withClient(admin, async (db) => {
    await db.query('SELECT pg_sleep_until($1)', [new Date(at)])
    return db.query<{ count: number }>("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1 AND backend_type = 'client backend'", [database])
  }).then(({ rows: [backends] }) => backends?.count, unread)
}

async function settleWithCounters(admin: string) {
  const before = await clusterCounters(admin)
  await sleep(settleMs)
  return { before, after: await clusterCounters(admin) }
}

function recorded(samples: readonly SlotSample[]) {
  return samples.map(({ at, free, pending }) => ({ at, free: [...free], pending: [...pending] }))
}

async function generate(host: Host, clientVcpus: readonly number[], { script, size }: LoadScript, dropId: number): Promise<PromiseSettledResult<string>[]> {
  const shards = clientVcpus.map((cpu, index) =>
    client(host, String(cpu), images.loadgen, [
      'node',
      `src/${script}`,
      apiOrigins(apiInstances),
      String(dropId),
      String(size),
      `${String(index)}/${String(clientVcpus.length)}`,
      sessionKey,
    ]),
  )
  return Promise.allSettled(shards)
}

function recordsOf(outputs: readonly PromiseSettledResult<string>[]): { records: RequestRecord[]; failures: unknown[] } {
  const records: RequestRecord[] = []
  const failures: unknown[] = []
  for (const output of outputs) {
    if (output.status === 'rejected') {
      failures.push(output.reason)
      continue
    }
    try {
      for (const record of parseRecords(output.value)) records.push(record)
    } catch (error) {
      failures.push(error)
    }
  }
  return { records, failures }
}

async function run(
  host: Host,
  lab: Lab,
  experiment: string,
  setup: DropSettings,
  generator: LoadScript,
  databaseConnections: number,
  fault?: Fault,
): Promise<Run> {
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
  const keep = (measured: object) => {
    writeRaw(experiment, database, { commit: lab.commit, cpusets, setup, generator, databaseConnections, fault, ...measured })
  }
  const redisRun = setup.approach === 'redis'
  const capacityRun = generator.script === 'capacity.ts'
  return cleaningUp(async () => {
    await createDatabase(lab.admin, database, template)
    const injector = fault === undefined ? undefined : { fault, engine: await localEngine(host) }
    await withClient(url, (db) => db.query('CHECKPOINT'))
    const settle = capacityRun ? await settleWithCounters(lab.admin) : undefined
    if (redisRun) await startRedis(host, cpusets.system, runRedisSettings)
    await allSucceeded([startApis(host, apiInstances, database, cpusets.system, databaseConnections), startWorkers(host, workers, database, cpusets.system)])
    const drop = await createDrop(url, setup)
    if (redisRun) await untilRedisHas(host, redisKeysOf(drop.id).ready)
    await createChangeSlot(url, database)
    const sampler = redisRun && generator.script === 'drop.ts' ? startSlotSampler(labSlotSampler, drop.id, cpusets.system) : undefined
    let samplerStop: Promise<string> | undefined
    const stopSampler = () =>
      (samplerStop ??= sampler?.stop().then(
        () => 'stopped',
        (reason: unknown) => `could not be stopped: ${String(reason)}`,
      ))
    const slotsRecord = async (freeSlots: number[] | string) => {
      const stop = await stopSampler()
      return { freeSlots, samples: sampler && recorded(sampler.samples), sampler: stop, firstRejected: sampler?.firstRejected() }
    }
    const beforeLoad = capacityRun ? await clusterCounters(lab.admin) : undefined
    const loadStartedAt = Date.now()
    const backendsAtWindowEnd = capacityRun ? clientBackendsAt(lab.admin, database, drop.startsAt + capacityMs) : undefined
    const injecting = injector === undefined ? undefined : inject(injector.engine, lab.admin, { database, ...drop }, injector.fault, setup.approach)
    const generating = generate(host, clientVcpus, generator, drop.id).then((outputs) => ({ outputs, endedAt: Date.now() }))
    const { outputs, endedAt: loadEndedAt } = await generating.finally(() => injecting)
    const load = { startedAt: loadStartedAt, endedAt: loadEndedAt }
    const faultLog = await injecting
    const { records, failures } = recordsOf(outputs)
    const containerProblems = async () => {
      const states = await systemStates(host)
      return { stopped: stoppedOf(states), restarted: unexplainedStarts(states, drop.createdAt, faultLog) }
    }
    const counters = capacityRun
      ? { settle, load: { before: beforeLoad, after: await clusterCounters(lab.admin), clientBackends: await backendsAtWindowEnd } }
      : undefined
    keep({ dropId: drop.id, load, startsAt: drop.startsAt, records, counters, faultLog })
    try {
      if (failures.length > 0) throw new AggregateError(failures, `${String(failures.length)} generator shards failed: ${failures.map(String).join('; ')}`)
      const { endedAt, settledAt } = await settled(url, drop.id)
      const told = toldFrom(records, (buyer) => labBuyer(buyer).accountId)
      await stopSampler()
      const freeSlots = redisRun ? await freeSlotsOf(host, drop.id) : undefined
      const verdict = await checkRun({
        databaseUrl: url,
        changeSlot: database,
        dropId: drop.id,
        told,
        ...(freeSlots !== undefined && {
          redis: {
            freeSlots,
            sampling: sampler ? { from: drop.startsAt, to: settledAt, samples: sampler.samples } : null,
            faults: faultLog?.downtimes.some((downtime) => downtime.killedAt !== null) ?? false,
          },
        }),
      })
      const done = {
        database,
        dropId: drop.id,
        load,
        startsAt: drop.startsAt,
        endedAt,
        settledAt,
        records,
        verdict,
        changes: await changes(),
        ...(await containerProblems()),
        ...(faultLog && { faultLog }),
      }
      keep({ ...done, counters, ...(freeSlots !== undefined && { slots: await slotsRecord(freeSlots) }) })
      return done
    } catch (error) {
      await stopSampler()
      const freeSlots = redisRun ? await freeSlotsOf(host, drop.id).catch(unread) : undefined
      const { stopped, restarted } = await containerProblems().catch((reason: unknown) => ({ stopped: unread(reason), restarted: unread(reason) }))
      keep({
        dropId: drop.id,
        load,
        startsAt: drop.startsAt,
        records,
        changes: await changes().catch(unread),
        stopped,
        restarted,
        counters,
        faultLog,
        ...(freeSlots !== undefined && { slots: await slotsRecord(freeSlots) }),
        failure: String(error),
      })
      throw error
    }
  }, [() => removeApps(host), ...(redisRun ? [() => host.docker(['rm', '-f', containers.slotSampler, containers.redis])] : []), () => clearRuns(lab.admin)])
}

async function dropRun(host: Host, lab: Lab, experiment: string, plan: DropPlan): Promise<{ run: Run; metrics: DropMetrics }> {
  const setup = { approach: plan.approach, stock: plan.stock, holdSeconds: 10, sellingSeconds: 120 }
  const done = await run(host, lab, experiment, setup, { script: 'drop.ts', size: plan.burst }, databaseConnectionsOf(plan), plan.fault)
  return { run: done, metrics: dropMetrics(done.records, done.startsAt, done.verdict.soldOutAt?.getTime() ?? null, done.endedAt) }
}

async function capacityCell(host: Host, lab: Lab, experiment: string, plan: CapacityPlan): Promise<{ run: Run; metrics: CapacityMetrics }> {
  const setup = {
    approach: plan.approach,
    stock: Math.ceil((1.2 * plan.rate * capacityMs) / 1000),
    holdSeconds: 30,
    sellingSeconds: (capacityMs + requestTimeoutMs) / 1000,
  }
  const done = await run(host, lab, experiment, setup, { script: 'capacity.ts', size: plan.rate }, databaseConnectionsOf(plan))
  return { run: done, metrics: capacityMetrics(done.records, done.startsAt, plan.rate) }
}

export type Plan = DropPlan | CapacityPlan

export type Measured = { kind: 'drop'; metrics: DropMetrics } | { kind: 'capacity'; metrics: CapacityMetrics }

export type Outcome = Measured & { run: Run }

export async function runPlan(host: Host, lab: Lab, experiment: string, plan: Plan): Promise<Outcome> {
  return plan.kind === 'drop'
    ? { kind: 'drop', ...(await dropRun(host, lab, experiment, plan)) }
    : { kind: 'capacity', ...(await capacityCell(host, lab, experiment, plan)) }
}

export function databaseConnectionsOf(plan: Plan): number {
  return plan.databaseConnections ?? defaultDatabaseConnections
}

const naiveRaces: readonly Violation['invariant'][] = ['I1', 'I2']

export function asExpected(plan: Plan, { violations, maxOversell }: Verdict): boolean {
  if (plan.approach !== 'naive') return violations.length === 0
  const racesOnly = violations.every(({ invariant }) => naiveRaces.includes(invariant))
  return racesOnly && (maxOversell > 0 || databaseConnectionsOf(plan) < defaultDatabaseConnections)
}

export type ReportedVerdict = Omit<Verdict, 'violations'> & { violations: number; firstViolations: Verdict['violations'] }

export function reportedVerdict({ violations, ...verdict }: Verdict): ReportedVerdict {
  return { ...verdict, violations: violations.length, firstViolations: violations.slice(0, 20) }
}

export function problems(run: Pick<Run, 'stopped' | 'restarted' | 'verdict' | 'faultLog'>, metrics: Signals): string[] {
  const { sparseSampling } = run.verdict
  return [
    ...invalidity(metrics),
    ...run.stopped.map((state) => `container ${state}`),
    ...run.restarted.map((start) => `container ${start}`),
    ...(sparseSampling ? [sparseSampling] : []),
    ...(run.faultLog ? faultProblems(run.faultLog) : []),
  ]
}
