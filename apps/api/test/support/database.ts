import { randomInt } from 'node:crypto'
import pg from 'pg'
import { inject } from 'vitest'
import { createDatabase, databaseUrl, dropDatabase, testAdminUrl } from '@szechuan/db'
import { forgetDrops } from './slots.ts'
import { testDatabaseName } from './test-databases.ts'

export interface TestDatabase {
  url: string
  pool: pg.Pool
  drop(): Promise<void>
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = testDatabaseName('szechuan_test')
  await createDatabase(testAdminUrl, name, inject('templateDatabase'))
  const url = databaseUrl(testAdminUrl, name)
  const pool = new pg.Pool({ connectionString: url, max: 4 })
  await pool.query("SELECT setval('drops_id_seq', $1)", [randomInt(1_000_000, 2 ** 47)])
  return {
    url,
    pool,
    async drop() {
      const { rows } = await pool.query<{ id: string }>('SELECT id FROM drops')
      await pool.end()
      await dropDatabase(testAdminUrl, name)
      await forgetDrops(rows.map((row) => Number(row.id)))
    },
  }
}
