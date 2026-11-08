import { randomInt } from 'node:crypto'
import pg from 'pg'
import { inject, onTestFinished } from 'vitest'
import { createDatabase, databaseUrl, dropTestDatabase, testAdminUrl, testDatabaseName } from '@szechuan/db'
import { forgetDrops } from './slots.ts'

export interface TestDatabase {
  url: string
  pool: pg.Pool
  drop(): Promise<void>
}

export function aPool(url: string, config: pg.PoolConfig): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, ...config })
  pool.on('error', () => undefined)
  pool.on('connect', (client) => client.on('error', () => undefined))
  return pool
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = testDatabaseName('szechuan_test')
  await createDatabase(testAdminUrl, name, inject('templateDatabase'))
  const url = databaseUrl(testAdminUrl, name)
  const pool = aPool(url, { max: 4 })
  await pool.query("SELECT setval('drops_id_seq', $1)", [randomInt(1_000_000, 2 ** 47)])
  return {
    url,
    pool,
    async drop() {
      const { rows } = await pool.query<{ id: string }>('SELECT id FROM drops')
      await pool.end()
      try {
        await forgetDrops(rows.map((row) => Number(row.id)))
      } finally {
        await dropTestDatabase(testAdminUrl, name)
      }
    },
  }
}

export async function aClient(db: TestDatabase): Promise<pg.Client> {
  const client = new pg.Client(db.url)
  client.on('error', () => undefined)
  await client.connect()
  onTestFinished(() => client.end())
  return client
}
