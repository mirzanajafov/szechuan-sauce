import { setTimeout as delay } from 'node:timers/promises'
import { testAdminUrl, withClient } from '@szechuan/db'
import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'
import { aClient, createTestDatabase } from './support/database.ts'

async function endedByTheServer(pid: number | undefined): Promise<void> {
  if (pid === undefined) throw new Error('the connection read no backend of its own')
  await withClient(testAdminUrl, (admin) => admin.query('SELECT pg_terminate_backend($1, 5000)', [pid]))
}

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

describe("a test database's connections", () => {
  it('lets the pool drop an idle connection the server ended and connect again, rather than taking the test run down', async () => {
    const db = await createTestDatabase()
    onTestFinished(() => db.drop())

    await endedByTheServer((await db.pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid)

    await expect.poll(() => db.pool.idleCount).toBe(0)
    expect((await db.pool.query<{ one: number }>('SELECT 1 AS one')).rows).toEqual([{ one: 1 }])
  })

  it('fails the next statement of a client a test checked out of the pool when the server ends it, rather than taking the test run down', async () => {
    const db = await createTestDatabase()
    onTestFinished(() => db.drop())
    const client = await db.pool.connect()

    try {
      await endedByTheServer((await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid)

      await expect(client.query('SELECT 1')).rejects.toBeInstanceOf(Error)
    } finally {
      client.release(true)
    }
  })

  it("fails the next statement of a test's own client the server ended, rather than taking the test run down", async () => {
    const db = await createTestDatabase()
    onTestFinished(() => db.drop())
    const client = await aClient(db)

    await endedByTheServer((await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid)

    await expect(client.query('SELECT 1')).rejects.toBeInstanceOf(Error)
  })
})
