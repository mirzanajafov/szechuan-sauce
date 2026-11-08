import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  createDatabase,
  databaseUrl,
  dropDatabase,
  dropLeftoverTestDatabases,
  dropTestDatabase,
  testAdminUrl,
  testDatabaseName,
  uniqueDatabaseName,
  withClient,
} from '../src/databases.ts'

const twoHoursMs = 2 * 60 * 60_000
const fiftyNineMinutesMs = 59 * 60_000

async function aDatabase(name: string): Promise<string> {
  await createDatabase(testAdminUrl, name)
  onTestFinished(() => dropTestDatabase(testAdminUrl, name))
  return name
}

async function aChangeSlot(database: string): Promise<void> {
  await withClient(databaseUrl(testAdminUrl, database), (client) => client.query("SELECT pg_create_logical_replication_slot($1, 'test_decoding')", [database]))
}

async function present(names: string[]): Promise<{ databases: string[]; slots: string[] }> {
  return withClient(testAdminUrl, async (admin) => ({
    databases: (await admin.query<{ datname: string }>('SELECT datname FROM pg_database WHERE datname = ANY($1)', [names])).rows
      .map((row) => row.datname)
      .sort(),
    slots: (await admin.query<{ slot_name: string }>('SELECT slot_name FROM pg_replication_slots WHERE slot_name = ANY($1)', [names])).rows
      .map((row) => row.slot_name)
      .sort(),
  }))
}

describe('dropping leftover test databases', () => {
  it('drops stamped test and shadow databases over an hour old that no client uses, with their change slots, and leaves every other database and slot alone', async () => {
    const now = new Date()
    const twoHoursAgo = new Date(now.getTime() - twoHoursMs)
    const leftover = await aDatabase(testDatabaseName('szechuan_test', twoHoursAgo))
    await aChangeSlot(leftover)
    const shadowLeftover = await aDatabase(testDatabaseName('szechuan_shadow', twoHoursAgo))
    const live = await aDatabase(testDatabaseName('szechuan_shadow', new Date(now.getTime() - fiftyNineMinutesMs)))
    await aChangeSlot(live)
    const busy = await aDatabase(testDatabaseName('szechuan_test', twoHoursAgo))
    await aChangeSlot(busy)
    const unstamped = await aDatabase(uniqueDatabaseName('szechuan_test'))
    const otherKind = await aDatabase(uniqueDatabaseName(`szechuan_other_${String(Math.floor(twoHoursAgo.getTime() / 1000))}`))
    const connection = new pg.Client(databaseUrl(testAdminUrl, busy))
    await connection.connect()
    onTestFinished(() => connection.end())

    const dropped = await dropLeftoverTestDatabases(testAdminUrl, now)

    const ours = [leftover, shadowLeftover, live, busy, unstamped, otherKind]
    expect(dropped.filter((name) => ours.includes(name)).sort()).toEqual([leftover, shadowLeftover].sort())
    expect(await present(ours)).toEqual({ databases: [busy, live, unstamped, otherKind].sort(), slots: [busy, live].sort() })
  })
})

describe('dropping a database', () => {
  it('lets a connection that has asked to close finish its statement and leave, instead of terminating it', async () => {
    const name = await aDatabase(testDatabaseName('szechuan_test'))
    const closing = new pg.Client(databaseUrl(testAdminUrl, name))
    const errors: unknown[] = []
    closing.on('error', (error: unknown) => errors.push(error))
    await closing.connect()
    closing.connection.query('DO $$ BEGIN PERFORM pg_sleep(0.5); END $$')
    closing.connection.end()

    expect(await dropDatabase(testAdminUrl, name)).toBe('dropped')

    expect(errors).toContainEqual(expect.objectContaining({ message: 'Received unexpected commandComplete message from backend.' }))
    expect(errors).not.toContainEqual(expect.objectContaining({ code: '57P01' }))
    expect((await present([name])).databases).toEqual([])
  })

  it('forces the drop when a connection stays open, says it had to, and the connection learns why it ended', async () => {
    const name = await aDatabase(testDatabaseName('szechuan_test'))
    const open = new pg.Client(databaseUrl(testAdminUrl, name))
    const ended = new Promise<unknown>((resolve) => open.on('error', resolve))
    await open.connect()

    expect(await dropDatabase(testAdminUrl, name)).toBe('forced')

    expect(await ended).toMatchObject({ code: '57P01' })
    expect((await present([name])).databases).toEqual([])
  })
})

describe('working on one connection', () => {
  const endedByTheServer = async (pid: number) => {
    await withClient(testAdminUrl, (admin) => admin.query('SELECT pg_terminate_backend($1, 5000)', [pid]))
  }
  const backendOf = async (client: pg.Client) => (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0

  it('rejects the statement a connection was running when the server ends it, rather than taking the process down', async () => {
    const work = withClient(testAdminUrl, async (client) => {
      const pid = await backendOf(client)
      await Promise.all([client.query('SELECT pg_sleep(5)'), endedByTheServer(pid)])
    })

    await expect(work).rejects.toMatchObject({ code: '57P01' })
  })

  it('fails the next statement of a connection the server ended while it was idle, rather than taking the process down', async () => {
    const work = withClient(testAdminUrl, async (client) => {
      await endedByTheServer(await backendOf(client))
      await client.query('SELECT 1')
    })

    await expect(work).rejects.toThrow('not queryable')
  })
})
