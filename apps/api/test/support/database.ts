import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { inject } from 'vitest'
import { databaseUrl, withAdmin } from '../../prisma/databases.ts'

export const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://szechuan:szechuan@127.0.0.1:5451/postgres'

export interface TestDatabase {
  url: string
  pool: pg.Pool
  drop(): Promise<void>
}

export function uniqueDatabaseName(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}

export function testDatabaseUrl(name: string): string {
  return databaseUrl(adminUrl, name)
}

export async function createDatabase(name: string): Promise<void> {
  await withAdmin(adminUrl, (admin) => admin.query(`CREATE DATABASE ${name}`))
}

export async function dropDatabase(name: string): Promise<void> {
  await withAdmin(adminUrl, (admin) => admin.query(`DROP DATABASE ${name} WITH (FORCE)`))
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = uniqueDatabaseName('szechuan_test')
  await withAdmin(adminUrl, (admin) => admin.query(`CREATE DATABASE ${name} TEMPLATE ${inject('templateDatabase')}`))
  const url = testDatabaseUrl(name)
  const pool = new pg.Pool({ connectionString: url, max: 4 })
  return {
    url,
    pool,
    async drop() {
      await pool.end()
      await dropDatabase(name)
    },
  }
}
