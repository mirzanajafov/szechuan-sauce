export interface SessionKey {
  id: string
  secret: Buffer
}

export type SessionKeys = readonly [SessionKey, ...SessionKey[]]

export const connectionWaitMs = 5000
export const apiStatementTimeoutMs = 2000
export const longestPurchaseMs = connectionWaitMs + apiStatementTimeoutMs
export const orphanGraceMs = longestPurchaseMs + 3000
export const claimOwnedMs = orphanGraceMs - 1000
export const openingMarginMs = 5000
export const queueWaitMs = 2000
export const queuePollMs = 5000
export const defaultPowDifficulty = 18
const hardestPowDifficulty = 28
const workerPoolSize = 8
const workerStatementTimeoutMs = 10_000

export interface DatabaseConfig {
  url: string
  poolSize: number
  statementTimeoutMs: number
}

export interface ApiConfig {
  port: number
  database: DatabaseConfig
  redisUrl: string
  sessionKeys: SessionKeys
  powDifficulty: number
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
}

export function loadApiConfig(env: NodeJS.ProcessEnv): ApiConfig {
  return {
    port: readPort(env, 'PORT', 3150),
    database: {
      url: readRequired(env, 'DATABASE_URL'),
      poolSize: readInteger(env, 'DATABASE_POOL_SIZE', 20, 1, 1000),
      statementTimeoutMs: apiStatementTimeoutMs,
    },
    redisUrl: readRequired(env, 'REDIS_URL'),
    sessionKeys: parseSessionKeys(readRequired(env, 'SESSION_KEYS')),
    powDifficulty: readInteger(
      env,
      'POW_DIFFICULTY',
      defaultPowDifficulty,
      1,
      hardestPowDifficulty,
      'since past 28 bits a sub-puzzle can run out of 32-bit counters',
    ),
  }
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
  }
}

function readPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  return readInteger(env, name, fallback, 1, 65_535)
}

function readInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number, why?: string): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < min || value > max)
    throw new Error(`${name} must be an integer between ${String(min)} and ${String(max)}${why ? `, ${why}` : ''}, got "${raw}"`)
  return value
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
