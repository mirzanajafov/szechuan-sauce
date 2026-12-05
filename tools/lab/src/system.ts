import type { BotMutant } from '@szechuan/contracts'
import { setTimeout as sleep } from 'node:timers/promises'
import { databaseUrl } from '@szechuan/db'
import { freeSlotsFrom, redisKeysOf } from '@szechuan/invariants'
import { labPowDifficulty } from '@szechuan/loadgen'
import {
  type LogsRead,
  checkpointLine,
  type LoggedLine,
  type LoopDelay,
  parseLoopDelays,
  parseSettledDrops,
  parseSweeps,
  parseTickFailures,
  type PostgresRead,
  type RefusedWrite,
  refusedWrite,
  type WorkerRead,
} from './container-logs.ts'
import type { DockerInfo } from './environment.ts'
import type { Host } from './host.ts'
import { unread } from './output.ts'
import { allSucceeded } from './settle.ts'
import { createPostgresProxy, toxiproxyVersion } from './toxiproxy.ts'

export const label = 'szechuan-lab'
export const images = {
  postgres: 'postgres:17.10-alpine',
  redis: 'redis:8.10.2-alpine',
  k6: 'grafana/k6:1.8.2',
  python: 'python:3.14.9-alpine',
  toxiproxy: 'ghcr.io/shopify/toxiproxy:2.12.0',
  api: `${label}-api`,
  apiMutants: `${label}-api-mutants`,
  loadgen: `${label}-loadgen`,
}
export const publicImages = [images.postgres, images.redis, images.k6]
export const labImages = [...publicImages, images.python, images.toxiproxy]
export const postgresSettings = { synchronous_commit: 'on', fsync: 'on', wal_level: 'logical', shared_buffers: '256MB', max_connections: '200' }
export const redisSettings = { appendonly: 'yes', appendfsync: 'everysec' }
export const runRedisSettings = { ...redisSettings, 'auto-aof-rewrite-percentage': '0' }

const vcpus = 16

export function cpuSplit(clientVcpuCount: number) {
  const clientVcpus = Array.from({ length: clientVcpuCount }, (_, index) => vcpus - clientVcpuCount + index)
  const cpusets = { system: `0-${String(vcpus - clientVcpuCount - 1)}`, clients: clientVcpus.join(','), unpinned: `0-${String(vcpus - 1)}` }
  return { clientVcpus, cpusets }
}

export type CpuSplit = ReturnType<typeof cpuSplit>
export const seriesSplit = cpuSplit(4)

export const containers = {
  postgres: `${label}-postgres`,
  redis: `${label}-redis`,
  api: (index: number) => `${label}-api-${String(index)}`,
  worker: (index: number) => `${label}-worker-${String(index)}`,
  sampler: `${label}-sampler`,
  slotSampler: `${label}-slot-sampler`,
  clockSampler: `${label}-clock-sampler`,
  toxiproxy: `${label}-toxiproxy`,
  aofSidecar: `${label}-aof-sidecar`,
  healthProbe: `${label}-health-probe`,
  activitySampler: `${label}-activity-sampler`,
}
export const postgresUser = 'szechuan'
export const postgresPassword = 'szechuan'
export const defaultDatabase = 'szechuan'
const network = label
const networkSubnet = '10.77.0.0/24'
const dynamicAddresses = '10.77.0.128/25'
export const labRedisAddress = '10.77.0.10'
const labCgroup = `/${label}`
export const labVmSampler = { name: containers.sampler, label, image: images.postgres, cgroup: labCgroup }
export const labSlotSampler = { name: containers.slotSampler, label, image: images.redis, cgroup: labCgroup, network, redis: containers.redis }
export const labClockSampler = { name: containers.clockSampler, label, image: images.python, cgroup: labCgroup }
export const labHealthProbe = { name: containers.healthProbe, label, image: images.api, cgroup: labCgroup, network }
export const labActivitySampler = {
  name: containers.activitySampler,
  label,
  image: images.postgres,
  cgroup: labCgroup,
  network,
  postgres: containers.postgres,
  user: postgresUser,
  password: postgresPassword,
  maintenance: defaultDatabase,
}
export const redisData = `${label}-redis-data`
export const labAofSidecar = {
  name: containers.aofSidecar,
  label,
  image: images.redis,
  cgroup: labCgroup,
  network,
  redis: containers.redis,
  volume: redisData,
  file: '/data/appendonlydir/appendonly.aof.1.incr.aof',
}
const volume = `${label}-pgdata`
const appLabel = `${label}.app`
const systemLabel = `${label}.system`
const login = `${postgresUser}:${postgresPassword}`
export type PostgresRoute = 'direct' | 'proxied'

export interface Routes {
  postgres: PostgresRoute
  redisAddress?: string
}

const direct: Routes = { postgres: 'direct' }
const postgresOn: Record<PostgresRoute, string> = { direct: containers.postgres, proxied: containers.toxiproxy }
const networkAdminUrl = (route: PostgresRoute) => `postgresql://${login}@${postgresOn[route]}:5432/postgres`
const networkRedisUrl = `redis://${containers.redis}:6379`
export const sessionKey = 'lab:bGFiLW9ubHktc2Vzc2lvbi1rZXktbm90LWEtc2VjcmV0IQ=='
const apps = {
  api: { memory: '256m', port: 3150, command: [] },
  worker: { memory: '192m', port: 3151, command: ['node', 'dist/worker.js'] },
}

export type App = keyof typeof apps

const firstAddress: Record<App, number> = { api: 20, worker: 30 }

function appAddress(app: App, index: number): string {
  return `10.77.0.${String(firstAddress[app] + index)}`
}

export function appOrigin(app: App, index: number): string {
  return `http://${appAddress(app, index)}:${String(apps[app].port)}`
}

export function healthUrl(app: App, index: number): string {
  return `${appOrigin(app, index)}/health`
}

export function healthProbe(app: App): string[] {
  return ['node', '-e', `fetch('http://127.0.0.1:${String(apps[app].port)}/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`]
}

export function requireLayout(docker: DockerInfo): void {
  if (docker.cpus !== vcpus) throw new Error(`the cpusets are laid out for ${String(vcpus)} vCPUs and Docker has ${String(docker.cpus)}`)
}

async function publishedAt(host: Host, container: string, port: number): Promise<string> {
  if (!host.local) throw new Error(`only a ${container} on this machine is published to it`)
  const published = (await host.docker(['port', container, `${String(port)}/tcp`])).trim().split('\n')[0] ?? ''
  if (!/^127\.0\.0\.1:\d+$/.test(published)) throw new Error(`${container} is published at "${published}", not on the loopback address`)
  return published
}

export async function adminUrl(host: Host): Promise<string> {
  return `postgresql://${login}@${await publishedAt(host, containers.postgres, 5432)}/postgres`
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

function inLab(host: Host, cgroup: string): string[] {
  return ['--label', label, ...(host.local ? ['--cgroup-parent', `${labCgroup}/${cgroup}`] : []), '--network', network]
}

function detached(host: Host, name: string, memory: string, cpus: string | undefined): string[] {
  return [
    'run',
    '-d',
    ...inLab(host, name),
    '--label',
    systemLabel,
    '--name',
    name,
    '--hostname',
    name,
    '--memory',
    memory,
    ...(cpus ? ['--cpuset-cpus', cpus] : []),
  ]
}

export async function createNetwork(host: Host): Promise<void> {
  await host.docker(['network', 'create', '--label', label, '--subnet', networkSubnet, '--ip-range', dynamicAddresses, network])
}

export async function startPostgres(host: Host, cpus?: string, settings = postgresSettings): Promise<void> {
  const options = Object.entries(settings).flatMap(([name, value]) => ['-c', `${name}=${value}`])
  await host.docker(['volume', 'create', '--label', label, volume])
  await host.docker([
    ...detached(host, containers.postgres, '768m', cpus),
    ...(host.local ? ['--publish', '127.0.0.1::5432'] : []),
    '-e',
    `POSTGRES_USER=${postgresUser}`,
    '-e',
    `POSTGRES_PASSWORD=${postgresPassword}`,
    '-e',
    `POSTGRES_DB=${defaultDatabase}`,
    '-v',
    `${volume}:/var/lib/postgresql/data`,
    images.postgres,
    'postgres',
    ...options,
  ])
  await until('Postgres', () => host.docker(['exec', containers.postgres, 'pg_isready', '-h', '127.0.0.1', '-U', postgresUser, '-d', defaultDatabase]))
}

export async function startRedis(host: Host, cpus?: string, settings: Record<string, string> = redisSettings, volume?: string): Promise<void> {
  const options = Object.entries(settings).flatMap(([name, value]) => [`--${name}`, value])
  if (volume) {
    const existing = (await host.docker(['volume', 'ls', '--quiet', '--filter', `name=${volume}`])).split('\n').map((name) => name.trim())
    if (existing.includes(volume)) throw new Error(`the volume ${volume} is left from an earlier run, and its Redis would load that run's AOF`)
    await host.docker(['volume', 'create', '--label', label, volume])
  }
  await host.docker([
    ...detached(host, containers.redis, '256m', cpus),
    '--ip',
    labRedisAddress,
    ...(volume ? ['-v', `${volume}:/data`] : []),
    images.redis,
    'redis-server',
    ...options,
  ])
  await until('Redis', () => redisCli(host, 'ping'))
}

export async function removeRunRedis(host: Host): Promise<void> {
  const removing = host.docker(['rm', '-f', containers.slotSampler, containers.aofSidecar, containers.redis])
  const removingVolume = removing.catch(() => undefined).then(() => host.docker(['volume', 'rm', '-f', redisData]))
  await allSucceeded([removing, removingVolume])
}

export interface Toxiproxy {
  api: string
  url: string
  address: string
}

function ipv4Of(what: string, docker: string): string {
  const address = docker.trim()
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) throw new Error(`Docker gave ${address} as ${what}`)
  return address
}

export async function labAddressOf(host: Host, container: string): Promise<string> {
  return ipv4Of(
    `the address of ${container}`,
    await host.docker(['inspect', '--format', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, container]),
  )
}

export async function startToxiproxy(host: Host, cpus?: string): Promise<Toxiproxy> {
  await host.docker([...detached(host, containers.toxiproxy, '128m', cpus), '--publish', '127.0.0.1::8474', '--publish', '127.0.0.1::5432', images.toxiproxy])
  const api = `http://${await publishedAt(host, containers.toxiproxy, 8474)}`
  await until('Toxiproxy', () => toxiproxyVersion(api))
  await createPostgresProxy(api, `${containers.postgres}:5432`)
  const [listening, address] = await Promise.all([publishedAt(host, containers.toxiproxy, 5432), labAddressOf(host, containers.toxiproxy)])
  return { api, url: `postgresql://${login}@${listening}/postgres`, address }
}

export function redisCli(host: Host, ...command: string[]): Promise<string> {
  return host.docker(['exec', containers.redis, 'redis-cli', ...command])
}

export async function freeSlotsOf(host: Host, dropId: number): Promise<number[]> {
  return freeSlotsFrom(dropId, (await redisCli(host, 'SMEMBERS', redisKeysOf(dropId).free)).split('\n').filter(Boolean))
}

export async function untilRedisHas(host: Host, key: string): Promise<void> {
  await until(key, async () => {
    if ((await redisCli(host, 'EXISTS', key)).trim() !== '1') throw new Error(`${key} is missing`)
  })
}

async function startApps(
  host: Host,
  app: App,
  count: number,
  environment: Record<string, string>,
  cpus: string | undefined,
  redisAddress: string | undefined,
  image = images.api,
): Promise<void> {
  const { memory, command } = apps[app]
  const settings = Object.entries(environment).flatMap(([name, value]) => ['-e', `${name}=${value}`])
  const pinned = redisAddress ? ['--add-host', `${containers.redis}:${redisAddress}`] : []
  const names = Array.from({ length: count }, (_, index) => containers[app](index + 1))
  await allSucceeded(
    names.map((name, index) =>
      host.docker([
        ...detached(host, name, memory, cpus),
        '--ip',
        appAddress(app, index + 1),
        '--init',
        '--label',
        appLabel,
        ...pinned,
        ...settings,
        image,
        ...command,
      ]),
    ),
  )
  await allSucceeded(names.map((name) => until(name, () => host.docker(['exec', name, ...healthProbe(app)]))))
}

export const defaultDatabaseConnections = 20
export const settleMs = 30_000

export type Defenses = { limits: false; proofOfWork: boolean } | { limits: true; proofOfWork: true }

const unlimited: Defenses = { limits: false, proofOfWork: true }

export interface ApiSettings {
  defenses?: Defenses
  mutants?: readonly BotMutant[]
  lineOrder?: 'arrival'
  traced?: true
}

const botMutants: Record<BotMutant, true> = { M12: true, M13: true, M14: true, M15: true }

export function isBotMutant(name: string): name is BotMutant {
  return Object.hasOwn(botMutants, name)
}

export function startApis(
  host: Host,
  count: number,
  database: string,
  cpus?: string,
  databaseConnections = defaultDatabaseConnections,
  routes: Routes = direct,
  { defenses = unlimited, mutants = [], lineOrder, traced }: ApiSettings = {},
): Promise<void> {
  const environment = {
    DATABASE_URL: databaseUrl(networkAdminUrl(routes.postgres), database),
    REDIS_URL: networkRedisUrl,
    SESSION_KEYS: sessionKey,
    DATABASE_POOL_SIZE: String(databaseConnections),
    POW_DIFFICULTY: String(defenses.proofOfWork ? labPowDifficulty : 0),
    LIMITS: defenses.limits ? 'on' : 'off',
    ...(defenses.limits && { TRUSTED_PROXIES: dynamicAddresses }),
    ...(mutants.length > 0 && { MUTANTS: mutants.join(',') }),
    ...(lineOrder && { LINE_ORDER: lineOrder }),
    ...(traced && { EVENT_LOOP_LOG: 'on' }),
  }
  return startApps(host, 'api', count, environment, cpus, routes.redisAddress, mutants.length > 0 ? images.apiMutants : images.api)
}

export function startWorkers(host: Host, count: number, database: string, cpus?: string, routes: Routes = direct, sweepTickMs?: number): Promise<void> {
  const environment = {
    DATABASE_URL: databaseUrl(networkAdminUrl(routes.postgres), database),
    REDIS_URL: networkRedisUrl,
    NO_COLOR: '1',
    ...(sweepTickMs !== undefined && { SWEEP_TICK_MS: String(sweepTickMs) }),
  }
  return startApps(host, 'worker', count, environment, cpus, routes.redisAddress)
}

async function workerLog(host: Host, worker: string): Promise<WorkerRead> {
  const lines: string[] = []
  await host.logs(worker, (line) => lines.push(line))
  return {
    tickFailures: parseTickFailures(worker, lines),
    settledDrops: parseSettledDrops(worker, lines),
    sweeps: parseSweeps(lines),
    linesRead: lines.length,
  }
}

async function postgresLog(host: Host, since: string): Promise<PostgresRead> {
  const refusedWrites: RefusedWrite[] = []
  const checkpoints: LoggedLine[] = []
  let linesRead = 0
  await host.logs(
    containers.postgres,
    (line) => {
      linesRead += 1
      const refused = refusedWrite(line)
      if (refused) refusedWrites.push(refused)
      const checkpoint = checkpointLine(line)
      if (checkpoint) checkpoints.push(checkpoint)
    },
    since,
  )
  return { refusedWrites, checkpoints, linesRead }
}

export async function readRunLogs(host: Host, workerCount: number, since: string): Promise<LogsRead> {
  const names = Array.from({ length: workerCount }, (_, index) => containers.worker(index + 1))
  const [workers, postgres] = await Promise.all([
    Promise.all(names.map(async (worker): Promise<[string, WorkerRead | string]> => [worker, await workerLog(host, worker).catch(unread)])),
    postgresLog(host, since).catch(unread),
  ])
  return { workers: Object.fromEntries(workers), postgres }
}

export async function readLoopDelays(host: Host, apiCount: number): Promise<Record<string, LoopDelay[] | string>> {
  const names = Array.from({ length: apiCount }, (_, index) => containers.api(index + 1))
  const read = async (api: string) => {
    const lines: string[] = []
    await host.logs(api, (line) => lines.push(line))
    return parseLoopDelays(lines)
  }
  return Object.fromEntries(await Promise.all(names.map(async (api): Promise<[string, LoopDelay[] | string]> => [api, await read(api).catch(unread)])))
}

async function labelled(host: Host, kind: string[], name: string): Promise<string[]> {
  return (await host.docker([...kind, '-q', '--filter', `label=${name}`])).split('\n').filter(Boolean)
}

export async function foreignContainers(host: Host): Promise<string[]> {
  const ours = new Set(await labelled(host, ['ps'], label))
  const running = (await host.docker(['ps', '--format', '{{.ID}} {{.Names}}'])).split('\n').filter(Boolean)
  return running.flatMap((line) => {
    const [id = '', name = ''] = line.split(' ')
    return ours.has(id) ? [] : [name]
  })
}

export async function removeApps(host: Host): Promise<void> {
  const running = await labelled(host, ['ps', '-a'], appLabel)
  if (running.length > 0) await host.docker(['rm', '-f', ...running])
}

export function dockerTime(value: string): number {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?Z$/.exec(value)
  if (!match?.[1]) throw new Error(`Docker gave ${value} as a time`)
  return Date.parse(`${match[1]}Z`) + Number(match[2] ?? 0) * 1000
}

export interface ContainerState {
  name: string
  running: boolean
  oomKilled: boolean
  restartCount: number
  startedAt: number
}

export async function systemStates(host: Host): Promise<ContainerState[]> {
  const ids = await labelled(host, ['ps', '-a'], systemLabel)
  if (ids.length === 0) return []
  const states = await host.docker(['inspect', '--format', '{{.Name}} {{.State.Running}} {{.State.OOMKilled}} {{.State.StartedAt}} {{.RestartCount}}', ...ids])
  return states
    .split('\n')
    .filter(Boolean)
    .map((state) => {
      const [name = '', running, oomKilled, startedAt = '', restartCount] = state.split(' ')
      return {
        name: name.slice(1),
        running: running === 'true',
        oomKilled: oomKilled === 'true',
        startedAt: dockerTime(startedAt),
        restartCount: Number(restartCount),
      }
    })
}

export function stoppedOf(states: readonly ContainerState[]): string[] {
  return states.flatMap(({ name, running, oomKilled }) => {
    if (oomKilled) return [`${name} was killed for its memory`]
    return running ? [] : [`${name} stopped`]
  })
}

export async function removeSystem(host: Host): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const left = await labelled(host, ['ps', '-a'], label)
    if (left.length === 0) break
    try {
      await host.docker(['rm', '-f', ...left])
      break
    } catch (error) {
      if (attempt === 2) throw error
      await sleep(1000)
    }
  }
  for (const id of await labelled(host, ['network', 'ls'], label)) await host.docker(['network', 'rm', id])
  for (const id of await labelled(host, ['volume', 'ls'], label)) await host.docker(['volume', 'rm', id])
}

export function apiOrigins(apiInstances: number): string {
  return Array.from({ length: apiInstances }, (_, index) => appOrigin('api', index + 1)).join(',')
}

export async function pinPostgres(host: Host, cpus: string): Promise<void> {
  await host.docker(['update', '--cpuset-cpus', cpus, containers.postgres])
}

export function psql(host: Host, ...statements: string[]): Promise<string> {
  return host.docker([
    'exec',
    containers.postgres,
    'psql',
    '-U',
    postgresUser,
    '-d',
    defaultDatabase,
    '-qtAX',
    ...statements.flatMap((statement) => ['-c', statement]),
  ])
}

const clientMemory = '1g'
const clientCgroup = (cpus: string | undefined) => `${label}-client-${cpus?.replaceAll(',', '_') ?? 'unpinned'}`
const clientCap = ['--memory', clientMemory, '--memory-swap', clientMemory]

export function clientCommand(host: Host, cpus: string | undefined, image: string, command: readonly string[]): string[] {
  return [
    'run',
    '--rm',
    '-i',
    '--init',
    '--log-driver',
    'none',
    ...inLab(host, clientCgroup(cpus)),
    ...clientCap,
    ...(cpus ? ['--cpuset-cpus', cpus] : []),
    image,
    ...command,
  ]
}

export function client(host: Host, cpus: string | undefined, image: string, command: readonly string[], input?: string): Promise<string> {
  return host.docker(clientCommand(host, cpus, image, command), input)
}
