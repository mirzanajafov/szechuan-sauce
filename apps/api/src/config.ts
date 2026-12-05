import { isIP } from 'node:net'
import { compile } from '@fastify/proxy-addr'

export interface SessionKey {
  id: string
  secret: Buffer
}

export type SessionKeys = readonly [SessionKey, ...SessionKey[]]

export type LineOrder = 'lottery' | 'arrival'

export const connectionWaitMs = 5000
export const apiStatementTimeoutMs = 2000
export const longestPurchaseMs = connectionWaitMs + apiStatementTimeoutMs
export const orphanGraceMs = longestPurchaseMs + 3000
export const claimOwnedMs = orphanGraceMs - 1000
export const openingMarginMs = 5000
export const queueWaitMs = 2000
export const queuePollMs = 5000
export const eventLoopDelay = { resolutionMs: 10, loggedEveryMs: 1000 }
const defaultPowDifficulty = 18
const hardestPowDifficulty = 28
const workerPoolSize = 8
const workerStatementTimeoutMs = 10_000
const highestDemoAdmissionRate = 10_000

export interface DatabaseConfig {
  url: string
  poolSize: number
  statementTimeoutMs: number
}

export interface DemoConfig {
  admissionRate: number
}

export interface ApiConfig {
  port: number
  database: DatabaseConfig
  redisUrl: string
  sessionKeys: SessionKeys
  powDifficulty: number
  limits: boolean
  trustedProxies: string[]
  lineOrder: LineOrder
  eventLoopLog: boolean
  demo: DemoConfig | undefined
}

export interface WorkerConfig {
  port: number
  database: DatabaseConfig
  redisUrl: string
  dropTickMs: number
  sweepTickMs: number
  reconcileTickMs: number
  queueTickMs: number
  queueIdleMs: number
  roomTickMs: number
  demo: { tickMs: number } | undefined
}

export function loadApiConfig(env: NodeJS.ProcessEnv): ApiConfig {
  const limits = readSwitch(env, 'LIMITS', true)
  const powDifficulty = readInteger(env, 'POW_DIFFICULTY', defaultPowDifficulty, 0, hardestPowDifficulty)
  if (powDifficulty === 0 && limits) throw new Error('POW_DIFFICULTY=0 turns the proof of work off, which the API allows only when LIMITS=off is said as well')
  const lineOrder = readLineOrder(env)
  const eventLoopLog = readSwitch(env, 'EVENT_LOOP_LOG', false)
  return {
    port: readPort(env, 'PORT', 3150),
    database: {
      url: readRequired(env, 'DATABASE_URL'),
      poolSize: readInteger(env, 'DATABASE_POOL_SIZE', 20, 1, 1000),
      statementTimeoutMs: apiStatementTimeoutMs,
    },
    redisUrl: readRequired(env, 'REDIS_URL'),
    sessionKeys: parseSessionKeys(readRequired(env, 'SESSION_KEYS')),
    powDifficulty,
    limits,
    trustedProxies: readTrustedProxies(env, limits),
    lineOrder,
    eventLoopLog,
    demo: readDemo(env, limits, lineOrder, eventLoopLog),
  }
}

export function configWarnings({
  limits,
  powDifficulty,
  lineOrder,
  eventLoopLog,
}: Pick<ApiConfig, 'limits' | 'powDifficulty' | 'lineOrder' | 'eventLoopLog'>): string[] {
  return [
    ...(limits ? [] : ['the bot limits are off (LIMITS=off)']),
    ...(powDifficulty === 0 ? ['the proof of work is off (POW_DIFFICULTY=0)'] : []),
    ...(lineOrder === 'arrival' ? ['the line before the start is in arrival order, not a lottery (LINE_ORDER=arrival)'] : []),
    ...(eventLoopLog ? ["the event loop's delay is logged every second (EVENT_LOOP_LOG=on)"] : []),
  ]
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  return {
    port: readPort(env, 'WORKER_PORT', 3151),
    database: { url: readRequired(env, 'DATABASE_URL'), poolSize: workerPoolSize, statementTimeoutMs: workerStatementTimeoutMs },
    redisUrl: readRequired(env, 'REDIS_URL'),
    dropTickMs: readInteger(env, 'DROP_TICK_MS', 200, 10, 60_000),
    sweepTickMs: readInteger(env, 'SWEEP_TICK_MS', 200, 10, 60_000),
    reconcileTickMs: readInteger(env, 'RECONCILE_TICK_MS', 1000, 10, 60_000),
    queueTickMs: readInteger(env, 'QUEUE_TICK_MS', 10, 10, 60_000),
    queueIdleMs: readInteger(env, 'QUEUE_IDLE_MS', 200, 10, 60_000),
    roomTickMs: readInteger(env, 'ROOM_TICK_MS', 100, 10, 60_000),
    demo: readSwitch(env, 'DEMO', false) ? { tickMs: readInteger(env, 'DEMO_TICK_MS', 500, 10, 60_000) } : undefined,
  }
}

function readPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  return readInteger(env, name, fallback, 1, 65_535)
}

function readInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  return raw === undefined || raw === '' ? fallback : parseInteger(name, raw, min, max)
}

function parseInteger(name: string, raw: string, min: number, max: number): number {
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < min || value > max) throw new Error(`${name} must be an integer between ${String(min)} and ${String(max)}, got "${raw}"`)
  return value
}

function readSwitch(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  if (raw !== 'on' && raw !== 'off') throw new Error(`${name} must be on or off, got "${raw}"`)
  return raw === 'on'
}

function readLineOrder(env: NodeJS.ProcessEnv): LineOrder {
  const raw = env.LINE_ORDER
  if (raw === undefined || raw === '') return 'lottery'
  if (raw !== 'lottery' && raw !== 'arrival') throw new Error(`LINE_ORDER must be lottery or arrival, got "${raw}"`)
  return raw
}

function readDemo(env: NodeJS.ProcessEnv, limits: boolean, lineOrder: LineOrder, eventLoopLog: boolean): DemoConfig | undefined {
  if (!readSwitch(env, 'DEMO', false)) return undefined
  if (!limits) throw new Error('DEMO=on needs LIMITS on, since the limit of one start per address is one of the bounds of the demo')
  if (lineOrder !== 'lottery') throw new Error('DEMO=on needs the lottery, since LINE_ORDER=arrival exists only for the lab to measure the lottery against')
  if (eventLoopLog) throw new Error('DEMO=on needs EVENT_LOOP_LOG off, since it exists only for the lab to trace a run')
  return { admissionRate: parseInteger('DEMO_ADMISSION_RATE', readRequired(env, 'DEMO_ADMISSION_RATE'), 1, highestDemoAdmissionRate) }
}

function readTrustedProxies(env: NodeJS.ProcessEnv, limits: boolean): string[] {
  const raw = env.TRUSTED_PROXIES ?? ''
  if (raw === 'none') return []
  if (raw !== '') return parseTrustedProxies(raw)
  if (limits)
    throw new Error(
      'with LIMITS on, TRUSTED_PROXIES must name the proxies in front of the API as CIDR blocks, or be none when clients reach it directly, since behind a proxy every client would otherwise share its address',
    )
  return []
}

function parseTrustedProxies(value: string): string[] {
  return value.split(',').map((entry) => {
    const [address = '', prefix = '', ...rest] = entry.split('/')
    const version = isIP(address)
    const longest = version === 6 ? 128 : 32
    if (version === 0 || rest.length > 0 || !/^\d{1,3}$/.test(prefix) || Number(prefix) > longest)
      throw new Error(`TRUSTED_PROXIES must be a comma-separated list of CIDR blocks such as 10.0.0.0/8, got "${entry}"`)
    try {
      compile([entry])
    } catch (error) {
      throw new Error(`TRUSTED_PROXIES has "${entry}", which the server's proxy check can't run with`, { cause: error })
    }
    return entry
  })
}

function readRequired(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

export function parseSessionKeys(value: string): SessionKeys {
  const keys = value.split(',').map((entry) => {
    const [id, encoded, ...rest] = entry.split(':')
    const secret = Buffer.from(encoded ?? '', 'base64')
    if (!id || !/^[a-z0-9]+$/.test(id) || rest.length > 0 || secret.length < 32 || secret.toString('base64') !== encoded) {
      throw new Error('SESSION_KEYS must be a comma-separated list of id:secret entries, each secret base64 of at least 32 bytes')
    }
    return { id, secret }
  })
  if (new Set(keys.map((key) => key.id)).size !== keys.length) throw new Error('SESSION_KEYS must not repeat a key id')
  const [first, ...others] = keys
  if (!first) throw new Error('SESSION_KEYS must hold at least one key')
  return [first, ...others]
}
