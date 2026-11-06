import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  createDatabase,
  databaseUrl,
  dropDatabase,
  dropLeftoverTestDatabases,
  testAdminUrl,
  testDatabaseName,
  uniqueDatabaseName,
  withClient,
} from '../src/databases.ts'

const twoHoursMs = 2 * 60 * 60_000
const fiftyNineMinutesMs = 59 * 60_000

async function aDatabase(name: string): Promise<string> {
  await createDatabase(testAdminUrl, name)
  onTestFinished(() => dropDatabase(testAdminUrl, name))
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
  it('gives a connection that stays open the time Postgres waits for it, then forces the drop, and the connection learns why it ended', async () => {
    const name = await aDatabase(testDatabaseName('szechuan_test'))
    const open = new pg.Client(databaseUrl(testAdminUrl, name))
    const ended = new Promise<unknown>((resolve) => open.on('error', resolve))
    await open.connect()
    const startedAt = Date.now()

    await dropDatabase(testAdminUrl, name)

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4500)
    expect(await ended).toMatchObject({ code: '57P01' })
    expect((await present([name])).databases).toEqual([])
  })
})
