import type { ApiConfig, DatabaseConfig, SessionKeys, WorkerConfig } from '../../src/config.ts'
import type { DropConfig } from '../../src/drops/drops.repository.ts'
import { SessionTokens } from '../../src/sessions/session-tokens.ts'
import { SignedTokens } from '../../src/tokens/signed-tokens.ts'

export const sessionKeys: SessionKeys = [{ id: 'k1', secret: Buffer.alloc(32, 1) }]

export const never = 2 ** 31 - 1

export const sessionTokens = (keys: SessionKeys = sessionKeys): SessionTokens => new SessionTokens(new SignedTokens(keys))

export const testRedisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6391'

export function databaseConfig(url: string, poolSize = 4): DatabaseConfig {
  return { url, poolSize, statementTimeoutMs: 2000 }
}

export function apiConfig(databaseUrl = 'postgresql://unused@127.0.0.1:1/unused', poolSize?: number): ApiConfig {
  return {
    port: 0,
    database: databaseConfig(databaseUrl, poolSize),
    redisUrl: testRedisUrl,
    sessionKeys,
    powDifficulty: 4,
    limits: false,
    trustedProxies: [],
    lineOrder: 'lottery',
    eventLoopLog: false,
    demo: undefined,
  }
}

export function workerConfig(databaseUrl = 'postgresql://unused@127.0.0.1:1/unused'): WorkerConfig {
  return {
    port: 0,
    database: databaseConfig(databaseUrl),
    redisUrl: testRedisUrl,
    dropTickMs: never,
    sweepTickMs: never,
    reconcileTickMs: never,
    queueTickMs: never,
    queueIdleMs: 200,
    roomTickMs: never,
    demo: undefined,
  }
}

export function aDrop(overrides: Partial<DropConfig> = {}): DropConfig {
  const now = Date.now()
  return {
    name: 'test drop',
    stock: 10,
    approach: 'update',
    room: false,
    opensAt: new Date(now - 120_000),
    startsAt: new Date(now - 60_000),
    endsAt: new Date(now + 120_000),
    holdSeconds: 10,
    admissionRate: null,
    ...overrides,
  }
}
