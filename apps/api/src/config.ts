import { parseSessionKeys, type SessionKeys } from './sessions/session-tokens.ts'

export interface DatabaseConfig {
  url: string
  poolSize: number
  statementTimeoutMs: number | false
}

export interface ApiConfig {
  port: number
  database: DatabaseConfig
  sessionKeys: SessionKeys
}

export interface WorkerConfig {
  port: number
  database: DatabaseConfig
  dropTickMs: number
}

export function loadApiConfig(env: NodeJS.ProcessEnv): ApiConfig {
  return {
    port: readPort(env, 'PORT', 3150),
    database: { url: readRequired(env, 'DATABASE_URL'), poolSize: readInteger(env, 'DATABASE_POOL_SIZE', 20, 1, 1000), statementTimeoutMs: 2000 },
    sessionKeys: parseSessionKeys(readRequired(env, 'SESSION_KEYS')),
  }
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  return {
    port: readPort(env, 'WORKER_PORT', 3151),
    database: { url: readRequired(env, 'DATABASE_URL'), poolSize: readInteger(env, 'DATABASE_POOL_SIZE', 8, 1, 1000), statementTimeoutMs: 10_000 },
    dropTickMs: readInteger(env, 'DROP_TICK_MS', 200, 10, 60_000),
  }
}

export function readPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  return readInteger(env, name, fallback, 1, 65_535)
}

function readInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < min || value > max) throw new Error(`${name} must be an integer between ${String(min)} and ${String(max)}, got "${raw}"`)
  return value
}

function readRequired(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}
