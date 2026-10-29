import { setTimeout as sleep } from 'node:timers/promises'
import { summarize } from '@szechuan/loadgen'
import { type Host, quote } from '../host.ts'
import { constantRateScript, parseK6Run } from '../k6.ts'
import { parseRateSummary } from '../rate-run.ts'

export const label = 'szechuan-spike'
export const images = {
  postgres: 'postgres:17.10-alpine',
  redis: 'redis:8.10.2-alpine',
  k6: 'grafana/k6:1.8.2',
  api: 'szechuan-spike-api',
  loadgen: 'szechuan-spike-loadgen',
}
export const postgresSettings = { synchronous_commit: 'on', fsync: 'on', wal_level: 'logical', shared_buffers: '256MB', max_connections: '200' }

const network = 'szechuan-spike'
const volume = 'szechuan-spike-pgdata'
const postgres = 'szechuan-spike-postgres'
const redis = 'szechuan-spike-redis'
const apiName = (index: number) => `szechuan-spike-api-${String(index)}`
const sessionKeys = 'spike:c3Bpa2Utb25seS1zZXNzaW9uLWtleS1ub3QtYS1zZWNyZXQ='
const update = 'UPDATE reference SET n = n + 1 WHERE id = 1;'

export const durations = { cellSeconds: 30, selectOneSeconds: 10, endpointWarmUpMs: 2000, endpointMs: 10_000, probeWarmUpMs: 2000, probeMs: 8000 }
export const endpointRate = 1000
const cellClients = ['-c', '8', '-j', '4']

export interface Timed {
  startedAt: number
  endedAt: number
}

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
  openLoop: Latency & { rate: number; scheduled: number; count: number }
}

export interface GeneratorStep {
  vcpus: number
  rate: number
  worstScheduleLagP99Ms: number
  worstDispatchP50Ms: number
  failures: number
}

export type Placement = 'pinned' | 'unpinned'

export interface Floors {
  fsync: Fsync & Timed
  selectOne: Latency & Timed
  emptyEndpoint: Latency & Timed
  redis: Redis & Timed
}

export interface Repetition extends Floors {
  order: readonly [Placement, Placement]
  reference: Record<Placement, ReferenceCell>
  generator: GeneratorStep[]
}

export async function timed<T>(measure: () => Promise<T>): Promise<T & Timed> {
  const startedAt = Date.now()
  const measured = await measure()
  return { ...measured, startedAt, endedAt: Date.now() }
}

function sql(host: Host, ...statements: string[]): Promise<string> {
  return host.docker(['exec', postgres, 'psql', '-U', 'spike', '-d', 'spike', '-qtAX', ...statements.flatMap((statement) => ['-c', statement])])
}

async function until(what: string, ready: () => Promise<unknown>): Promise<void> {
  const deadline = Date.now() + 60_000
  for (;;) {
    try {
      await ready()
      return
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`${what} did not become ready in a minute`, { cause: error })
    }
    await sleep(250)
  }
}

export async function startSystem(host: Host, apiInstances: number, cpus?: string): Promise<void> {
  const common = ['run', '-d', '--label', label, '--network', network, ...(cpus ? ['--cpuset-cpus', cpus] : [])]
  const settings = Object.entries(postgresSettings).flatMap(([name, value]) => ['-c', `${name}=${value}`])
  await host.docker(['network', 'create', '--label', label, network])
  await host.docker(['volume', 'create', '--label', label, volume])
  await host.docker([
    ...common,
    '--name',
    postgres,
    '--memory',
    '768m',
    '-e',
    'POSTGRES_USER=spike',
    '-e',
    'POSTGRES_PASSWORD=spike',
    '-e',
    'POSTGRES_DB=spike',
    '-v',
    `${volume}:/var/lib/postgresql/data`,
    images.postgres,
    'postgres',
    ...settings,
  ])
  await host.docker([...common, '--name', redis, '--memory', '256m', images.redis, 'redis-server', '--appendonly', 'yes', '--appendfsync', 'everysec'])
  await until('Postgres', () => host.docker(['exec', postgres, 'pg_isready', '-h', '127.0.0.1', '-U', 'spike', '-d', 'spike']))
  const database = `DATABASE_URL=postgresql://spike:spike@${postgres}:5432/spike`
  const health = "fetch('http://127.0.0.1:3150/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
  for (let index = 1; index <= apiInstances; index += 1)
    await host.docker([...common, '--name', apiName(index), '--memory', '256m', '-e', database, '-e', `SESSION_KEYS=${sessionKeys}`, images.api])
  for (let index = 1; index <= apiInstances; index += 1) await until(apiName(index), () => host.docker(['exec', apiName(index), 'node', '-e', health]))
  await until('Redis', () => host.docker(['exec', redis, 'redis-cli', 'ping']))
  await sql(host, 'CREATE TABLE reference (id int PRIMARY KEY, n bigint NOT NULL)', 'INSERT INTO reference VALUES (1, 0)')
}

export async function removeSystem(host: Host): Promise<void> {
  const listed = async (kind: string[]) => (await host.docker([...kind, '-q', '--filter', `label=${label}`])).split('\n').filter(Boolean)
  const containers = await listed(['ps', '-a'])
  if (containers.length > 0) await host.docker(['rm', '-f', ...containers])
  for (const id of await listed(['network', 'ls'])) await host.docker(['network', 'rm', id])
  for (const id of await listed(['volume', 'ls'])) await host.docker(['volume', 'rm', id])
}

export function apiOrigins(apiInstances: number): string {
  return Array.from({ length: apiInstances }, (_, index) => `http://${apiName(index + 1)}:3150`).join(',')
}

export async function pinPostgres(host: Host, cpus: string): Promise<void> {
  await host.docker(['update', '--cpuset-cpus', cpus, postgres])
}

function client(host: Host, cpus: string | undefined, image: string, command: readonly string[], input?: string): Promise<string> {
  const pinned = cpus ? ['--cpuset-cpus', cpus] : []
  return host.docker(
    ['run', '--rm', '-i', '--label', label, '--network', network, '--memory', '1g', ...pinned, '-e', 'PGPASSWORD=spike', image, ...command],
    input,
  )
}

function pgbench(host: Host, cpus: string | undefined, statement: string, options: readonly string[], log: boolean): Promise<string> {
  const logging = log ? ['-l', '--log-prefix=/tmp/latency'] : []
  const command = ['pgbench', '-n', '-h', postgres, '-U', 'spike', '-f', '/tmp/script.sql', ...options, ...logging, 'spike'].join(' ')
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

export function parseRedisRoundTrip(csv: string): number {
  const [header = '', ...rows] = csv.trim().split('\n')
  const fields = (row: string) => [...row.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? '')
  const column = fields(header).indexOf('rps')
  const perSecond = Number.parseFloat(fields(rows.at(-1) ?? '')[column] ?? '')
  if (column < 0 || !(perSecond > 0)) throw new Error(`redis-benchmark printed no rate: ${csv}`)
  return 1000 / perSecond
}

export async function fsyncFloor(host: Host, secondsPerTest: number): Promise<Fsync> {
  return parseFsync(await host.docker(['exec', postgres, 'pg_test_fsync', '-s', String(secondsPerTest), '-f', '/var/lib/postgresql/data/pg_test_fsync.out']))
}

export async function selectOneFloor(host: Host, cpus?: string): Promise<Latency> {
  const { p50Ms, p99Ms } = parseLatencyLog(await pgbench(host, cpus, 'SELECT 1;', ['-c', '1', '-T', String(durations.selectOneSeconds)], true))
  return { p50Ms, p99Ms }
}

export async function emptyEndpointFloor(host: Host, cpus?: string): Promise<Latency> {
  const script = constantRateScript(endpointRate, durations.endpointWarmUpMs, durations.endpointMs)
  const run = parseK6Run(await client(host, cpus, images.k6, ['run', '--quiet', '-e', `URL=http://${apiName(1)}:3150/health`, '-'], script))
  if (run.failed > 0 || run.dropped > 0)
    throw new Error(`${String(run.failed)} requests to the empty endpoint failed and k6 dropped ${String(run.dropped)} arrivals`)
  return { p50Ms: run.medianMs, p99Ms: run.p99Ms }
}

export async function redisFloors(host: Host, cpus?: string): Promise<Redis> {
  const roundTrip = async (command: string[]) =>
    parseRedisRoundTrip(await client(host, cpus, images.redis, ['redis-benchmark', '-h', redis, '-c', '1', '-n', '20000', '--csv', ...command]))
  return { pingRoundTripMs: await roundTrip(['PING']), emptyLuaRoundTripMs: await roundTrip(['EVAL', 'return 1', '0']) }
}

async function freshCell(host: Host): Promise<void> {
  await sql(host, 'VACUUM reference', 'CHECKPOINT')
}

export async function closedLoopThroughput(host: Host, cpus?: string): Promise<number> {
  await freshCell(host)
  return parseThroughput(await pgbench(host, cpus, update, [...cellClients, '-T', String(durations.cellSeconds)], false))
}

export function referenceCell(host: Host, rate: number, cpus?: string): Promise<ReferenceCell> {
  return timed(async () => {
    const throughput = await closedLoopThroughput(host, cpus)
    await freshCell(host)
    const openLoop = parseLatencyLog(await pgbench(host, cpus, update, [...cellClients, '-T', String(durations.cellSeconds), '-R', String(rate)], true))
    return { throughput, openLoop: { rate, scheduled: rate * durations.cellSeconds, ...openLoop } }
  })
}

export async function generatorStep(host: Host, cpus: readonly number[], rate: number, origins: string): Promise<GeneratorStep> {
  const share = String(Math.round(rate / cpus.length))
  const command = ['node', 'src/rate.ts', origins, '/health', share, String(durations.probeWarmUpMs), String(durations.probeMs)]
  const runs = (await Promise.all(cpus.map((cpu) => client(host, String(cpu), images.loadgen, command)))).map(parseRateSummary)
  return {
    vcpus: cpus.length,
    rate,
    worstScheduleLagP99Ms: Math.max(...runs.map((run) => run.scheduleLagP99Ms)),
    worstDispatchP50Ms: Math.max(...runs.map((run) => run.medianMs)),
    failures: runs.reduce((total, run) => total + run.failures, 0),
  }
}
