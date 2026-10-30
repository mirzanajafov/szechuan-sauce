import pg from 'pg'
import { inject } from 'vitest'
import { createDatabase, databaseUrl, dropDatabase, testAdminUrl, uniqueDatabaseName } from '@szechuan/db'

export interface TestDatabase {
  url: string
  pool: pg.Pool
  drop(): Promise<void>
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = uniqueDatabaseName('szechuan_test')
  await createDatabase(testAdminUrl, name, inject('templateDatabase'))
  const url = databaseUrl(testAdminUrl, name)
  const pool = new pg.Pool({ connectionString: url, max: 4 })
  return {
    url,
    pool,
    async drop() {
      await pool.end()
      await dropDatabase(testAdminUrl, name)
    },
  }
}
