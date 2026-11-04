import { createDatabase, databaseUrl, dropDatabase, testAdminUrl, uniqueDatabaseName, withClient } from '@szechuan/db'
import { createChangeSlot } from '@szechuan/invariants'
import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'
import { dropLeftoverTestDatabases, testDatabaseName } from './support/test-databases.ts'

const twoHoursMs = 2 * 60 * 60_000

async function aDatabase(name: string): Promise<string> {
  await createDatabase(testAdminUrl, name)
  onTestFinished(() => dropDatabase(testAdminUrl, name))
  return name
}

async function aChangeSlot(database: string): Promise<void> {
  await createChangeSlot(databaseUrl(testAdminUrl, database), database)
  onTestFinished(async () => {
    await withClient(testAdminUrl, (admin) =>
      admin.query('SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1', [database]),
    )
  })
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
  it('drops a stamped test database over an hour old that nobody uses, with its change slot, and leaves every other database and slot alone', async () => {
    const now = new Date()
    const twoHoursAgo = new Date(now.getTime() - twoHoursMs)
    const leftover = await aDatabase(testDatabaseName('szechuan_test', twoHoursAgo))
    await aChangeSlot(leftover)
    const live = await aDatabase(testDatabaseName('szechuan_shadow', now))
    const busy = await aDatabase(testDatabaseName('szechuan_test', twoHoursAgo))
    await aChangeSlot(busy)
    const unstamped = await aDatabase(uniqueDatabaseName('szechuan_test'))
    await aChangeSlot(unstamped)
    const connection = new pg.Client(databaseUrl(testAdminUrl, busy))
    await connection.connect()
    onTestFinished(() => connection.end())

    const cleanup = await dropLeftoverTestDatabases(testAdminUrl, now)

    if (cleanup.kind === 'skipped') throw new Error(`the cleanup skipped ${cleanup.host}`)
    const ours = [leftover, live, busy, unstamped]
    expect(cleanup.dropped.filter((name) => ours.includes(name))).toEqual([leftover])
    expect(await present(ours)).toEqual({ databases: [busy, live, unstamped].sort(), slots: [busy, unstamped].sort() })
  })
})
