import { randomInt } from 'node:crypto'
import pg from 'pg'
import { inject, onTestFinished } from 'vitest'
import { createDatabase, databaseUrl, dropDatabase, testAdminUrl, testDatabaseName } from '@szechuan/db'
import { forgetDrops } from './slots.ts'

export interface TestDatabase {
  url: string
  pool: pg.Pool
  drop(): Promise<void>
}

const ignore = () => undefined

export function testPool(config: pg.PoolConfig): pg.Pool {
  const pool = new pg.Pool(config)
  pool.on('error', ignore)
  pool.on('connect', (client) => client.on('error', ignore))
  return pool
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = testDatabaseName('szechuan_test')
  await createDatabase(testAdminUrl, name, inject('templateDatabase'))
  const url = databaseUrl(testAdminUrl, name)
  const pool = testPool({ connectionString: url, max: 4 })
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

export async function aClient(db: TestDatabase): Promise<pg.Client> {
  const client = new pg.Client(db.url)
  await client.connect()
  onTestFinished(() => client.end())
  return client
}
