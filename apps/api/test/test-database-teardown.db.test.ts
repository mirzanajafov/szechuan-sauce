import { setTimeout as delay } from 'node:timers/promises'
import { testAdminUrl, withClient } from '@szechuan/db'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createTestDatabase } from './support/database.ts'

describe("a test database's teardown", () => {
  it('drops the database and then fails, when a test left a connection open on it', async () => {
    const db = await createTestDatabase()
    const name = new URL(db.url).pathname.slice(1)
    const leaked = new pg.Client(db.url)
    const ended = new Promise<unknown>((resolve) => leaked.on('error', resolve))
    await leaked.connect()

    await expect(db.drop()).rejects.toThrow(`a test left a connection open on its database ${name}`)

    expect(await Promise.race([ended, delay(10_000, 'the leaked connection was never ended')])).toMatchObject({ code: '57P01' })
    const { rowCount } = await withClient(testAdminUrl, (admin) => admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]))
    expect(rowCount).toBe(0)
  })
})
