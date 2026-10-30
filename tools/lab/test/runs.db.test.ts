import { createDatabase, databaseUrl, dropDatabase, testAdminUrl as admin, uniqueDatabaseName, withClient } from '@szechuan/db'
import { createChangeSlot } from '@szechuan/invariants'
import { describe, expect, it, onTestFinished } from 'vitest'
import { clearRuns } from '../src/runs.ts'

describe('clearing what a dead run left behind', () => {
  it('drops a run database together with its change slot, and leaves every other database and slot alone', async () => {
    const run = uniqueDatabaseName('szechuan_run')
    const other = uniqueDatabaseName('szechuan_test')
    onTestFinished(async () => {
      await clearRuns(admin)
      await withClient(admin, (db) => db.query('SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1', [other]))
      await dropDatabase(admin, other)
    })
    for (const name of [run, other]) {
      await createDatabase(admin, name)
      await createChangeSlot(databaseUrl(admin, name), name)
    }

    await clearRuns(admin)

    const left = await withClient(admin, async (db) => ({
      databases: (await db.query<{ datname: string }>('SELECT datname FROM pg_database WHERE datname = ANY($1)', [[run, other]])).rows.map(
        (row) => row.datname,
      ),
      slots: (await db.query<{ slot_name: string }>('SELECT slot_name FROM pg_replication_slots WHERE slot_name = ANY($1)', [[run, other]])).rows.map(
        (row) => row.slot_name,
      ),
    }))
    expect(left).toEqual({ databases: [other], slots: [other] })
  })
})
