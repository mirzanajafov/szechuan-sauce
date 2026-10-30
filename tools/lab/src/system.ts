import { setTimeout as sleep } from 'node:timers/promises'
import { databaseUrl } from '@szechuan/db'
import type { DockerInfo } from './environment.ts'
import type { Host } from './host.ts'

export const label = 'szechuan-lab'
export const images = {
  postgres: 'postgres:17.10-alpine',
  redis: 'redis:8.10.2-alpine',
  k6: 'grafana/k6:1.8.2',
  api: `${label}-api`,
  loadgen: `${label}-loadgen`,
}
export const postgresSettings = { synchronous_commit: 'on', fsync: 'on', wal_level: 'logical', shared_buffers: '256MB', max_connections: '200' }

const vcpus = 16
const clientVcpuCount = 4
export const clientVcpus = Array.from({ length: clientVcpuCount }, (_, index) => vcpus - clientVcpuCount + index)
export const cpusets = { system: `0-${String(vcpus - clientVcpuCount - 1)}`, clients: clientVcpus.join(','), all: `0-${String(vcpus - 1)}` }

export const containers = {
  postgres: `${label}-postgres`,
  redis: `${label}-redis`,
  api: (index: number) => `${label}-api-${String(index)}`,
  sampler: `${label}-sampler`,
}
export const postgresUser = 'szechuan'
export const postgresPassword = 'szechuan'
export const defaultDatabase = 'szechuan'
const network = label
const volume = `${label}-pgdata`
const ownerLabel = `${label}.owner`
const owner = ['--label', `${ownerLabel}=${String(process.pid)}`]
const login = `${postgresUser}:${postgresPassword}`
const apiPort = 3150
const sessionKeys = 'lab:bGFiLW9ubHktc2Vzc2lvbi1rZXktbm90LWEtc2VjcmV0IQ=='

export function requireLayout(docker: DockerInfo): void {
  if (docker.cpus !== vcpus) throw new Error(`the cpusets are laid out for ${String(vcpus)} vCPUs and Docker has ${String(docker.cpus)}`)
}

export async function adminUrl(host: Host): Promise<string> {
  const published = (await host.docker(['port', containers.postgres, '5432/tcp'])).trim().split('\n')[0] ?? ''
  if (!/^127\.0\.0\.1:\d+$/.test(published)) throw new Error(`Postgres is published at "${published}", not on the loopback address`)
  return `postgresql://${login}@${published}/postgres`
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

function detached(name: string, memory: string, cpus: string | undefined): string[] {
  return ['run', '-d', '--label', label, ...owner, '--network', network, '--name', name, '--memory', memory, ...(cpus ? ['--cpuset-cpus', cpus] : [])]
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

export async function claimLab(host: Host): Promise<void> {
  const owners = (await host.docker(['ps', '-a', '--filter', `label=${label}`, '--format', `{{.Label "${ownerLabel}"}}`]))
    .split('\n')
    .filter(Boolean)
    .map(Number)
  const others = [...new Set(owners)].filter((pid) => pid !== process.pid && alive(pid))
  if (others.length > 0) throw new Error(`lab process ${others.join(', ')} is still running, and starting would remove its containers`)
  await removeSystem(host)
}

export async function createNetwork(host: Host): Promise<void> {
  await host.docker(['network', 'create', '--label', label, network])
}

export async function startPostgres(host: Host, { cpus, published = false }: { cpus?: string | undefined; published?: boolean } = {}): Promise<void> {
  const settings = Object.entries(postgresSettings).flatMap(([name, value]) => ['-c', `${name}=${value}`])
  await host.docker(['volume', 'create', '--label', label, volume])
  await host.docker([
    ...detached(containers.postgres, '768m', cpus),
    ...(published ? ['--publish', '127.0.0.1::5432'] : []),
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
    ...settings,
  ])
  await until('Postgres', () => host.docker(['exec', containers.postgres, 'pg_isready', '-h', '127.0.0.1', '-U', postgresUser, '-d', defaultDatabase]))
}

export async function startRedis(host: Host, cpus?: string): Promise<void> {
  await host.docker([...detached(containers.redis, '256m', cpus), images.redis, 'redis-server', '--appendonly', 'yes', '--appendfsync', 'everysec'])
  await until('Redis', () => host.docker(['exec', containers.redis, 'redis-cli', 'ping']))
}

export async function startApis(host: Host, count: number, database: string, cpus?: string): Promise<void> {
  const health = `fetch('http://127.0.0.1:${String(apiPort)}/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`
  for (let index = 1; index <= count; index += 1)
    await host.docker([
      ...detached(containers.api(index), '256m', cpus),
      '--init',
      '-e',
      `DATABASE_URL=${databaseUrl(`postgresql://${login}@${containers.postgres}:5432/postgres`, database)}`,
      '-e',
      `SESSION_KEYS=${sessionKeys}`,
      images.api,
    ])
  for (let index = 1; index <= count; index += 1) await until(containers.api(index), () => host.docker(['exec', containers.api(index), 'node', '-e', health]))
}

export async function removeSystem(host: Host): Promise<void> {
  const listed = async (kind: string[]) => (await host.docker([...kind, '-q', '--filter', `label=${label}`])).split('\n').filter(Boolean)
  const running = await listed(['ps', '-a'])
  if (running.length > 0) await host.docker(['rm', '-f', ...running])
  for (const id of await listed(['network', 'ls'])) await host.docker(['network', 'rm', id])
  for (const id of await listed(['volume', 'ls'])) await host.docker(['volume', 'rm', id])
}

export function apiOrigin(index: number): string {
  return `http://${containers.api(index)}:${String(apiPort)}`
}

export function apiOrigins(apiInstances: number): string {
  return Array.from({ length: apiInstances }, (_, index) => apiOrigin(index + 1)).join(',')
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

export function clientCommand(cpus: string | undefined, image: string, command: readonly string[]): string[] {
  return [
    'run',
    '--rm',
    '-i',
    '--init',
    '--label',
    label,
    ...owner,
    '--network',
    network,
    '--memory',
    '1g',
    ...(cpus ? ['--cpuset-cpus', cpus] : []),
    image,
    ...command,
  ]
}

export function client(host: Host, cpus: string | undefined, image: string, command: readonly string[], input?: string): Promise<string> {
  return host.docker(clientCommand(cpus, image, command), input)
}
