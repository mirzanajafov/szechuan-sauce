import { Logger } from '@nestjs/common'
import { testAdminUrl, withClient } from '@szechuan/db'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Database } from '../src/database/database.ts'
import { databaseConfig } from './support/builders.ts'
import { createTestDatabase } from './support/database.ts'

describe("the API's database", () => {
  it('fails a transaction whose connection the server ends mid-statement, logs what failed, and serves the next one', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    const db = await createTestDatabase()
    const database = new Database(databaseConfig(db.url, 2))
    onTestFinished(async () => {
      vi.restoreAllMocks()
      await database.onApplicationShutdown()
      await db.drop()
    })

    const ended = database.transaction(async (client) => {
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
})
