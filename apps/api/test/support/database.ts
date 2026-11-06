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

export async function endPool(pool: pg.Pool): Promise<void> {
  const open = pool.totalCount
  let closed = 0
  const allClosed = new Promise<void>((resolve) => {
    pool.on('remove', () => {
      closed += 1
      if (closed === open) resolve()
    })
  })
  await pool.end()
  if (open > 0) await allClosed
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
      await endPool(pool)
      await dropDatabase(testAdminUrl, name)
      await forgetDrops(rows.map((row) => Number(row.id)))
    },
  }
}

export async function aClient(db: TestDatabase): Promise<pg.Client> {
  const client = new pg.Client(db.url)
  onTestFinished(() => client.end())
  await client.connect()
  return client
}
