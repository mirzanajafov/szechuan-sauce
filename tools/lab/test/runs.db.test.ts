import { createDatabase, databaseUrl, dropDatabase, localAdminUrl, uniqueDatabaseName, withClient } from '@szechuan/db'
import { createChangeSlot, dropChangeSlot } from '@szechuan/invariants'
import { describe, expect, it, onTestFinished } from 'vitest'
import { clearRuns } from '../src/runs.ts'

const admin = process.env.TEST_DATABASE_ADMIN_URL ?? localAdminUrl

describe('clearing what a dead run left behind', () => {
  it('drops a run database together with its change slot, and leaves every other database and slot alone', async () => {
    const run = uniqueDatabaseName('szechuan_run')
    const other = uniqueDatabaseName('szechuan_test')
    for (const name of [run, other]) {
      await createDatabase(admin, name)
      await createChangeSlot(databaseUrl(admin, name), name)
    }
    onTestFinished(async () => {
      await clearRuns(admin)
      await dropChangeSlot(databaseUrl(admin, other), other)
      await dropDatabase(admin, other)
    })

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
