import { createDatabase, databaseUrl, dropDatabase, testAdminUrl, testDatabaseName } from '@szechuan/db'
import pg from 'pg'
import { describe, expect, inject, it, onTestFinished } from 'vitest'
import { endPool } from './support/database.ts'

describe("a test database's teardown", () => {
  it('has closed every connection of its pool by the time the pool has ended, so the forced drop that follows reaches none of them', async () => {
    const name = testDatabaseName('szechuan_test')
    await createDatabase(testAdminUrl, name, inject('templateDatabase'))
    onTestFinished(() => dropDatabase(testAdminUrl, name))
    const pool = new pg.Pool({ connectionString: databaseUrl(testAdminUrl, name), max: 4 })
    let open = 0
    pool.on('connect', (client) => {
      open += 1
      client.on('end', () => {
        open -= 1
      })
    })
    await Promise.all(Array.from({ length: 4 }, () => pool.query('SELECT pg_sleep(0.05)')))
    expect(open).toBe(4)

    await endPool(pool)

    expect(open).toBe(0)
  })
})
