import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { inject } from 'vitest'

export const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://szechuan:szechuan@127.0.0.1:5451/postgres'

export interface TestDatabase {
  url: string
  pool: pg.Pool
  drop(): Promise<void>
}

export function databaseUrl(name: string): string {
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  return url.toString()
}

export function uniqueDatabaseName(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}

export async function withAdmin<T>(work: (admin: pg.Client) => Promise<T>): Promise<T> {
  const admin = new pg.Client(adminUrl)
  await admin.connect()
  try {
    return await work(admin)
  } finally {
    await admin.end()
  }
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = uniqueDatabaseName('szechuan_test')
  await withAdmin((admin) => admin.query(`CREATE DATABASE ${name} TEMPLATE ${inject('templateDatabase')}`))
  const url = databaseUrl(name)
  const pool = new pg.Pool({ connectionString: url, max: 4 })
  return {
    url,
    pool,
    async drop() {
      await pool.end()
      await withAdmin((admin) => admin.query(`DROP DATABASE ${name} WITH (FORCE)`))
    },
  }
}
