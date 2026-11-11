import { redisKeysOf } from '@szechuan/invariants'
import { summarize } from '@szechuan/loadgen'
import { apiStatementTimeoutMs, claimOwnedMs } from '../../../apps/api/src/config.ts'
import { claimSlot } from '../../../apps/api/src/slots/scripts.ts'
import { type Host, quote } from './host.ts'
import { constantRateScript, parseK6Run } from './k6.ts'
import { parseRateSummary } from './rate-run.ts'
import {
  apiOrigin,
  client,
  containers,
  defaultDatabase,
  images,
  postgresPassword,
  postgresUser,
  psql,
  redisCli,
  redisData,
  removeRunRedis,
  runRedisSettings,
  startRedis,
} from './system.ts'
import { type Timed, timed } from './timed.ts'

const update = 'UPDATE reference SET n = n + 1 WHERE id = 1;'

export const durations = { cellSeconds: 30, selectOneSeconds: 10, endpointWarmUpMs: 2000, endpointMs: 10_000, probeWarmUpMs: 2000, probeMs: 8000 }
export const endpointRate = 1000
export const fsyncSecondsPerTest = 2
const cellClients = ['-c', '8', '-j', '4']

export interface Fsync {
  opsPerSecond: number
  usecsPerOp: number
}

export interface Latency {
  p50Ms: number
  p99Ms: number
}

export interface Redis {
  pingRoundTripMs: number
  emptyLuaRoundTripMs: number
}

export interface ReferenceCell extends Timed {
  throughput: number
  openLoop: Latency & { rate: number; expected: number; count: number }
}

export interface GeneratorStep {
  vcpus: number
  rate: number
  worstScheduleLagP99Ms: number
  worstDispatchP50Ms: number
  worstQueueWaitP99Ms: number
  failures: number
}

export interface Floors {
  fsync: Fsync & Timed
  selectOne: Latency & Timed
  emptyEndpoint: Latency & Timed
  redis: Redis & Timed
}

function pgbench(host: Host, cpus: string | undefined, statement: string, options: readonly string[], log: boolean): Promise<string> {
  const logging = log ? ['-l', '--log-prefix=/tmp/latency'] : []
  const command = [
    `PGPASSWORD=${postgresPassword}`,
    'pgbench',
    '-n',
    '-h',
    containers.postgres,
    '-U',
    postgresUser,
    '-f',
    '/tmp/script.sql',
    ...options,
    ...logging,
    defaultDatabase,
  ].join(' ')
  const script = `printf '%s\\n' ${quote(statement)} > /tmp/script.sql &&${log ? `${command} >&2 && cat /tmp/latency.*` : command}`
  return client(host, cpus, images.postgres, ['sh', '-c', script])
}

export function parseFsync(output: string): Fsync {
  const section = output.split('Compare file sync methods using one 8kB write')[1] ?? ''
  const line = section.split('\n').find((candidate) => candidate.trim().startsWith('fdatasync')) ?? ''
  const match = /([\d.]+) ops\/sec\s+([\d.]+) usecs\/op/.exec(line)
  if (!match?.[1] || !match[2]) throw new Error(`pg_test_fsync printed no fdatasync result for one 8kB write: ${output}`)
  return { opsPerSecond: Number(match[1]), usecsPerOp: Number(match[2]) }
}

export function parseThroughput(output: string): number {
  const match = /tps = ([\d.]+) \(without initial connection time\)/.exec(output)
  if (!match?.[1]) throw new Error(`pgbench printed no throughput: ${output}`)
  return Number(match[1])
}

export function parseLatencyLog(log: string): Latency & { count: number } {
  const micros = log
    .split('\n')
    .filter(Boolean)
    .map((line) => Number(line.split(' ')[2]))
  if (micros.length === 0 || micros.some(Number.isNaN)) throw new Error('the pgbench log has no latencies')
  const { count, p50, p99 } = summarize(micros)
  return { count, p50Ms: p50 / 1000, p99Ms: p99 / 1000 }
}

function benchmarkColumns(csv: string): (name: string) => number {
  const [header = '', ...rows] = csv.trim().split('\n')
  const cells = (row: string) => [...row.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? '')
  const names = cells(header)
  const last = cells(rows.at(-1) ?? '')
  return (name) => {
    const value = Number.parseFloat(last[names.indexOf(name)] ?? '')
    if (!(value > 0)) throw new Error(`redis-benchmark printed no ${name}: ${csv}`)
    return value
  }
}

export function parseRedisRoundTrip(csv: string): number {
  return 1000 / benchmarkColumns(csv)('rps')
}

export interface ClaimLoad {
  claimsPerSecond: number
  p50Ms: number
  p99Ms: number
}

export function parseClaimLoad(csv: string): ClaimLoad {
  const column = benchmarkColumns(csv)
  return { claimsPerSecond: column('rps'), p50Ms: column('p50_latency_ms'), p99Ms: column('p99_latency_ms') }
}

export type Appendfsync = 'everysec' | 'always'

export const claimBench = { slots: 240_000, closedLoopClaims: 100_000, roundTripClaims: 20_000, clients: 50, keyspace: 1_000_000_000, stamp: '1', strays: 50 }

export function claimBenchmarkCommand(sha: string, clients: number, claims: number): string[] {
  const { ready, claims: claimed, ended, free, pending } = redisKeysOf(1)
  return [
    'redis-benchmark',
    '-h',
    containers.redis,
    '-c',
    String(clients),
    '-n',
    String(claims),
    '-r',
    String(claimBench.keyspace),
    '--csv',
    'EVALSHA',
    sha,
    '5',
    ready,
    claimed,
    ended,
    free,
    pending,
    'acct:__rand_int__',
    claimBench.stamp,
    'key-__rand_int__',
    String(claimOwnedMs),
    String(apiStatementTimeoutMs),
  ]
}

export function strayClaims(slotsLeft: number): number {
  return slotsLeft - (claimBench.slots - claimBench.closedLoopClaims - claimBench.roundTripClaims)
}

export async function claimScriptCell(host: Host, cpus: { system: string; clients: string }, appendfsync: Appendfsync) {
  await startRedis(host, cpus.system, { ...runRedisSettings, appendfsync }, redisData)
  try {
    const { ready, free } = redisKeysOf(1)
    await redisCli(host, 'SET', ready, claimBench.stamp)
    await redisCli(host, 'EVAL', "for slot = 1, tonumber(ARGV[1]) do redis.call('SADD', KEYS[1], slot) end", '1', free, String(claimBench.slots))
    const sha = (await redisCli(host, 'SCRIPT', 'LOAD', claimSlot)).trim()
    const load = async (clients: number, claims: number) =>
      parseClaimLoad(await client(host, cpus.clients, images.redis, claimBenchmarkCommand(sha, clients, claims)))
    const closedLoop = await load(claimBench.clients, claimBench.closedLoopClaims)
    const roundTrip = await load(1, claimBench.roundTripClaims)
    const strays = strayClaims(Number((await redisCli(host, 'SCARD', free)).trim()))
    if (strays > claimBench.strays) throw new Error(`${String(strays)} claims popped no slot, so the benchmark measured replies other than fresh claims`)
    return { appendfsync, closedLoop, roundTrip, strays }
  } finally {
    await removeRunRedis(host)
  }
}

export async function fsyncFloor(host: Host, secondsPerTest: number): Promise<Fsync> {
  return parseFsync(
    await host.docker(['exec', containers.postgres, 'pg_test_fsync', '-s', String(secondsPerTest), '-f', '/var/lib/postgresql/data/pg_test_fsync.out']),
  )
}

export async function selectOneFloor(host: Host, cpus?: string): Promise<Latency> {
  const { p50Ms, p99Ms } = parseLatencyLog(await pgbench(host, cpus, 'SELECT 1;', ['-c', '1', '-T', String(durations.selectOneSeconds)], true))
  return { p50Ms, p99Ms }
}

export async function emptyEndpointFloor(host: Host, cpus?: string): Promise<Latency> {
  const script = constantRateScript(endpointRate, durations.endpointWarmUpMs, durations.endpointMs)
  const run = parseK6Run(await client(host, cpus, images.k6, ['run', '--quiet', '-e', `URL=${apiOrigin(1)}/health`, '-'], script))
  if (run.failed > 0 || run.dropped > 0)
    throw new Error(`${String(run.failed)} requests to the empty endpoint failed and k6 dropped ${String(run.dropped)} arrivals`)
  return { p50Ms: run.medianMs, p99Ms: run.p99Ms }
}

export async function redisFloors(host: Host, cpus?: string): Promise<Redis> {
  const roundTrip = async (command: string[]) =>
    parseRedisRoundTrip(await client(host, cpus, images.redis, ['redis-benchmark', '-h', containers.redis, '-c', '1', '-n', '20000', '--csv', ...command]))
  return { pingRoundTripMs: await roundTrip(['PING']), emptyLuaRoundTripMs: await roundTrip(['EVAL', 'return 1', '0']) }
}

export async function createReferenceTable(host: Host): Promise<void> {
  await psql(host, 'CREATE TABLE reference (id int PRIMARY KEY, n bigint NOT NULL)', 'INSERT INTO reference VALUES (1, 0)')
}

async function freshCell(host: Host): Promise<void> {
  await psql(host, 'VACUUM reference', 'CHECKPOINT')
}

export async function closedLoopThroughput(host: Host, cpus?: string): Promise<number> {
  await freshCell(host)
  return parseThroughput(await pgbench(host, cpus, update, [...cellClients, '-T', String(durations.cellSeconds)], false))
}

export function referenceRate(closedLoop: number): number {
  return Math.round(closedLoop / 2)
}

async function openLoopCell(host: Host, rate: number, cpus?: string): Promise<ReferenceCell['openLoop']> {
  await freshCell(host)
  const latency = parseLatencyLog(await pgbench(host, cpus, update, [...cellClients, '-T', String(durations.cellSeconds), '-R', String(rate)], true))
  return { rate, expected: rate * durations.cellSeconds, ...latency }
}

export function referenceCell(host: Host, rate: number, cpus?: string): Promise<ReferenceCell> {
  return timed(async () => ({ throughput: await closedLoopThroughput(host, cpus), openLoop: await openLoopCell(host, rate, cpus) }))
}

export function calibratedReferenceCell(host: Host, cpus?: string): Promise<ReferenceCell> {
  return timed(async () => {
    const throughput = await closedLoopThroughput(host, cpus)
    return { throughput, openLoop: await openLoopCell(host, referenceRate(throughput), cpus) }
  })
}

export async function generatorStep(host: Host, cpus: readonly number[], rate: number, origins: string, connectionsPerProcess: number): Promise<GeneratorStep> {
  const share = String(Math.round(rate / cpus.length))
  const command = ['node', 'src/rate.ts', origins, '/health', share, String(durations.probeWarmUpMs), String(durations.probeMs), String(connectionsPerProcess)]
  const runs = (await Promise.all(cpus.map((cpu) => client(host, String(cpu), images.loadgen, command)))).map(parseRateSummary)
  return {
    vcpus: cpus.length,
    rate,
    worstScheduleLagP99Ms: Math.max(...runs.map((run) => run.scheduleLagP99Ms)),
    worstDispatchP50Ms: Math.max(...runs.map((run) => run.medianMs)),
    worstQueueWaitP99Ms: Math.max(...runs.map((run) => run.queueWaitP99Ms)),
    failures: runs.reduce((total, run) => total + run.failures, 0),
  }
}

export async function measureFloors(host: Host, cpus?: string): Promise<Floors> {
  return {
    fsync: await timed(() => fsyncFloor(host, fsyncSecondsPerTest)),
    selectOne: await timed(() => selectOneFloor(host, cpus)),
    emptyEndpoint: await timed(() => emptyEndpointFloor(host, cpus)),
    redis: await timed(() => redisFloors(host, cpus)),
  }
}
