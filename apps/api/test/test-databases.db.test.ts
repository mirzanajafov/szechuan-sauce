import {
  createDatabase,
  databaseUrl,
  dropDatabase,
  dropLeftoverTestDatabases,
  testAdminUrl,
  testDatabaseName,
  uniqueDatabaseName,
  withClient,
} from '@szechuan/db'
import { createChangeSlot } from '@szechuan/invariants'
import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'

const twoHoursMs = 2 * 60 * 60_000

async function aDatabase(name: string): Promise<string> {
  await createDatabase(testAdminUrl, name)
  onTestFinished(() => dropDatabase(testAdminUrl, name))
  return name
}

async function aChangeSlot(database: string): Promise<void> {
  await createChangeSlot(databaseUrl(testAdminUrl, database), database)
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
  it('drops stamped test and shadow databases over an hour old that nobody uses, with their change slots, and leaves every other database and slot alone', async () => {
    const now = new Date()
    const twoHoursAgo = new Date(now.getTime() - twoHoursMs)
    const leftover = await aDatabase(testDatabaseName('szechuan_test', twoHoursAgo))
    await aChangeSlot(leftover)
    const shadowLeftover = await aDatabase(testDatabaseName('szechuan_shadow', twoHoursAgo))
    const live = await aDatabase(testDatabaseName('szechuan_shadow', now))
    const busy = await aDatabase(testDatabaseName('szechuan_test', twoHoursAgo))
    await aChangeSlot(busy)
    const unstamped = await aDatabase(uniqueDatabaseName('szechuan_test'))
    await aChangeSlot(unstamped)
    const connection = new pg.Client(databaseUrl(testAdminUrl, busy))
    await connection.connect()
    onTestFinished(() => connection.end())

    const dropped = await dropLeftoverTestDatabases(testAdminUrl, now)

    const ours = [leftover, shadowLeftover, live, busy, unstamped]
    expect(dropped.filter((name) => ours.includes(name)).sort()).toEqual([leftover, shadowLeftover].sort())
    expect(await present(ours)).toEqual({ databases: [busy, live, unstamped].sort(), slots: [busy, unstamped].sort() })
  })
})
