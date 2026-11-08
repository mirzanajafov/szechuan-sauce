import { Logger } from '@nestjs/common'
import { testAdminUrl, withClient } from '@szechuan/db'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Database } from '../src/database/database.ts'
import { databaseConfig } from './support/builders.ts'
import { createTestDatabase } from './support/database.ts'

async function aDatabase(poolSize: number): Promise<Database> {
  const db = await createTestDatabase()
  const database = new Database(databaseConfig(db.url, poolSize))
  onTestFinished(async () => {
    await database.onApplicationShutdown()
    await db.drop()
  })
  return database
}

describe("the API's database", () => {
  it('fails a transaction whose connection the server ends mid-statement, logs what failed, and serves the next one', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const database = await aDatabase(2)

    const ended = database.transaction(async (client) => {
      await client.query('SET LOCAL statement_timeout = 0')
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await Promise.all([
        client.query('SELECT pg_sleep(5)'),
        withClient(testAdminUrl, (admin) => admin.query('SELECT pg_terminate_backend($1, 5000)', [rows[0]?.pid])),
      ])
    })

    await expect(ended).rejects.toMatchObject({ code: '57P01' })
    expect(errors).toHaveBeenCalledWith('database connection in use failed: Connection terminated unexpectedly')
    expect(await database.transaction(async (client) => (await client.query<{ one: number }>('SELECT 1 AS one')).rows)).toEqual([{ one: 1 }])
  })

  it('takes its listener off a connection that goes back to the pool, so a connection reused many times carries one', async () => {
    const database = await aDatabase(1)

    for (let use = 0; use < 3; use += 1) await database.transaction((client) => client.query('SELECT 1'))
    const client = await database.pool.connect()

    try {
      expect(client.listenerCount('error')).toBe(1)
    } finally {
      client.release()
    }
  })
})
