import pg from 'pg'
import { inject } from 'vitest'
import { createDatabase, databaseUrl, dropDatabase, uniqueDatabaseName } from '../../prisma/databases.ts'

export const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://szechuan:szechuan@127.0.0.1:5451/postgres'

export interface TestDatabase {
  url: string
  pool: pg.Pool
  drop(): Promise<void>
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = uniqueDatabaseName('szechuan_test')
  await createDatabase(adminUrl, name, inject('templateDatabase'))
  const url = databaseUrl(adminUrl, name)
  const pool = new pg.Pool({ connectionString: url, max: 4 })
  return {
    url,
    pool,
    async drop() {
      await pool.end()
      await dropDatabase(adminUrl, name)
    },
  }
}
