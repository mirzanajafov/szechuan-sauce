import { setTimeout as sleep } from 'node:timers/promises'
import { createDatabase, databaseUrl, dropDatabase, uniqueDatabaseName, withClient } from '@szechuan/db'
import { checkRun, createChangeSlot, dropChangeSlot, type Verdict } from '@szechuan/invariants'
import { capacityWindow, labBuyer, parseRecords, type RequestRecord, requestTimeoutMs, toldFrom } from '@szechuan/loadgen'
import type { Host } from './host.ts'
import type { Lab } from './lab.ts'
import { type CapacityMetrics, capacityMetrics, type DropMetrics, dropMetrics } from './metrics.ts'
import { allSucceeded, cleaningUp } from './settle.ts'
import { apiOrigins, client, clientVcpus, cpusets, images, removeApps, sessionKey, startApis, startWorkers, stoppedContainers } from './system.ts'

export const approaches = ['naive', 'update', 'for_update', 'optimistic'] as const
export type Approach = (typeof approaches)[number]

interface DropSetup {
  approach: Approach
  stock: number
  holdSeconds: number
  sellingSeconds: number
  poolSize: number
}

export interface DropPlan {
  approach: Approach
  burst: number
  stock: number
  poolSize: number
}

export interface CapacityPlan {
  approach: Approach
  rate: number
  poolSize: number
}

export interface Run {
  database: string
  dropId: number
  startsAt: number
  endedAt: number
  settledAt: number
  records: RequestRecord[]
  verdict: Verdict
  changes: string[]
  stopped: string[]
}

const apiInstances = 2
const workers = 2
const leadSeconds = 15
const settleTimeoutMs = 5 * 60_000
const runPrefix = 'szechuan_run'
const capacityMs = capacityWindow.warmUpMs + capacityWindow.measuredMs

async function clearRuns(admin: string): Promise<void> {
  const { slots, runs } = await withClient(admin, async (db) => ({
    slots: (await db.query<{ slot_name: string; database: string }>("SELECT slot_name, database FROM pg_replication_slots WHERE slot_type = 'logical'")).rows,
    runs: (await db.query<{ datname: string }>('SELECT datname FROM pg_database WHERE starts_with(datname, $1)', [`${runPrefix}_`])).rows,
  }))
  for (const slot of slots) await dropChangeSlot(databaseUrl(admin, slot.database), slot.slot_name)
  for (const run of runs) await dropDatabase(admin, run.datname)
}

async function createDrop(url: string, setup: DropSetup): Promise<{ id: number; startsAt: number }> {
  const {
    rows: [drop],
  } = await withClient(url, (db) =>
    db.query<{ id: string; starts_at: Date }>(
      `WITH created AS (
       INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds)
       SELECT 'lab', $1, $2, false, start, start, start + make_interval(secs => $3), $4
       FROM (SELECT date_trunc('milliseconds', clock_timestamp()) + make_interval(secs => $5) AS start) planned
       RETURNING id, stock, starts_at
     ), stock AS (
       INSERT INTO drop_stock (drop_id, available) SELECT id, stock FROM created
     )
     SELECT id, starts_at FROM created`,
      [setup.stock, setup.approach, setup.sellingSeconds, setup.holdSeconds, leadSeconds],
    ),
  )
  if (!drop) throw new Error('inserting the drop returned no row')
  return { id: Number(drop.id), startsAt: drop.starts_at.getTime() }
}

async function settled(url: string, dropId: number): Promise<{ endedAt: number; settledAt: number }> {
  const deadline = Date.now() + settleTimeoutMs
  for (;;) {
    const {
      rows: [drop],
    } = await withClient(url, (db) =>
      db.query<{ ended_at: Date | null; settled_at: Date | null }>('SELECT ended_at, settled_at FROM drops WHERE id = $1', [dropId]),
    )
    if (drop?.ended_at && drop.settled_at) return { endedAt: drop.ended_at.getTime(), settledAt: drop.settled_at.getTime() }
    if (Date.now() > deadline) throw new Error(`drop ${String(dropId)} did not settle within ${String(settleTimeoutMs / 60_000)} minutes`)
    await sleep(500)
  }
}

async function generate(host: Host, command: (shard: string) => string[]): Promise<RequestRecord[]> {
  const shards = clientVcpus.map((cpu, index) => client(host, String(cpu), images.loadgen, command(`${String(index)}/${String(clientVcpus.length)}`)))
  await allSucceeded(shards)
  return (await Promise.all(shards)).flatMap(parseRecords)
}

async function run(host: Host, lab: Lab, setup: DropSetup, command: (dropId: number, shard: string) => string[]): Promise<Run> {
  await clearRuns(lab.admin)
  const database = uniqueDatabaseName(runPrefix)
  await createDatabase(lab.admin, database, lab.template)
  const url = databaseUrl(lab.admin, database)
  await withClient(url, (db) => db.query('CHECKPOINT'))
  return cleaningUp(async () => {
    await startApis(host, apiInstances, database, cpusets.system, setup.poolSize)
    await startWorkers(host, workers, database, cpusets.system)
    const drop = await createDrop(url, setup)
    await createChangeSlot(url, database)
    const records = await generate(host, (shard) => command(drop.id, shard))
    const { endedAt, settledAt } = await settled(url, drop.id)
    const told = toldFrom(records, (buyer) => labBuyer(buyer).accountId)
    const verdict = await checkRun({ databaseUrl: url, changeSlot: database, dropId: drop.id, told })
    const { rows: changes } = await withClient(url, (db) =>
      db.query<{ data: string }>("SELECT data FROM pg_logical_slot_peek_changes($1, NULL, NULL, 'include-xids', '1', 'include-timestamp', '1')", [database]),
    )
    return {
      database,
      dropId: drop.id,
      startsAt: drop.startsAt,
      endedAt,
      settledAt,
      records,
      verdict,
      changes: changes.map((change) => change.data),
      stopped: await stoppedContainers(host),
    }
  }, [() => removeApps(host), () => clearRuns(lab.admin)])
}

export async function dropRun(host: Host, lab: Lab, { approach, burst, stock, poolSize }: DropPlan): Promise<{ run: Run; metrics: DropMetrics }> {
  const setup = { approach, stock, holdSeconds: 10, sellingSeconds: 120, poolSize }
  const done = await run(host, lab, setup, (dropId, shard) => [
    'node',
    'src/drop.ts',
    apiOrigins(apiInstances),
    String(dropId),
    String(burst),
    shard,
    sessionKey,
  ])
  return { run: done, metrics: dropMetrics(done.records, done.startsAt, done.verdict.soldOutAt?.getTime() ?? null, done.endedAt) }
}

export async function capacityCell(host: Host, lab: Lab, { approach, rate, poolSize }: CapacityPlan): Promise<{ run: Run; metrics: CapacityMetrics }> {
  const setup = {
    approach,
    stock: Math.ceil((1.2 * rate * capacityMs) / 1000),
    holdSeconds: 30,
    sellingSeconds: (capacityMs + requestTimeoutMs) / 1000,
    poolSize,
  }
  const done = await run(host, lab, setup, (dropId, shard) => [
    'node',
    'src/capacity.ts',
    apiOrigins(apiInstances),
    String(dropId),
    String(rate),
    shard,
    sessionKey,
  ])
  return { run: done, metrics: capacityMetrics(done.records, done.startsAt, rate) }
}
