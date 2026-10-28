import type { ApiConfig, DatabaseConfig, WorkerConfig } from '../../src/config.ts'
import type { DropConfig } from '../../src/drops/drops.repository.ts'
import type { SessionKeys } from '../../src/sessions/session-tokens.ts'

export const sessionKeys: SessionKeys = [{ id: 'k1', secret: Buffer.alloc(32, 1) }]

function databaseConfig(url: string): DatabaseConfig {
  return { url, poolSize: 4, statementTimeoutMs: 2000 }
}

export function apiConfig(databaseUrl = 'postgresql://unused@127.0.0.1:1/unused'): ApiConfig {
  return { port: 0, database: databaseConfig(databaseUrl), sessionKeys }
}

export function workerConfig(databaseUrl = 'postgresql://unused@127.0.0.1:1/unused'): WorkerConfig {
  return { port: 0, database: databaseConfig(databaseUrl), dropTickMs: 60_000 }
}

export function aDrop(overrides: Partial<DropConfig> = {}): DropConfig {
  const now = Date.now()
  return {
    name: 'test drop',
    stock: 10,
    approach: 'update',
    room: false,
    opensAt: new Date(now - 60_000),
    startsAt: new Date(now - 1000),
    endsAt: new Date(now + 120_000),
    holdSeconds: 10,
    admissionRate: null,
    ...overrides,
  }
}
