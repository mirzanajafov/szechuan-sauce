import pg from 'pg'
import { inject } from 'vitest'
import { createDatabase, databaseUrl, dropDatabase, localAdminUrl, uniqueDatabaseName } from '@szechuan/db'

export const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? localAdminUrl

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
      try {
        await pool.query('SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = current_database()')
      } finally {
        await pool.end()
        await dropDatabase(adminUrl, name)
      }
    },
  }
}
