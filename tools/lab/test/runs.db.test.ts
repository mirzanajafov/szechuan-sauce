import { existsSync, rmdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  createDatabase,
  databaseUrl,
  dropTestDatabase,
  testAdminUrl as admin,
  testDatabaseName,
  testTemplate,
  uniqueDatabaseName,
  withClient,
} from '@szechuan/db'
import { createChangeSlot } from '@szechuan/invariants'
import { describe, expect, it, onTestFinished } from 'vitest'
import { rawPath } from '../src/output.ts'
import { clearRuns, clientBackendsAt, createDrop, dropRunDatabase } from '../src/runs.ts'

describe('clearing a finished run', () => {
  it('drops a run database together with its change slot, and leaves every other database and slot alone', async () => {
    const run = uniqueDatabaseName('szechuan_run')
    const other = testDatabaseName('szechuan_test')
    onTestFinished(async () => {
      await clearRuns(admin)
      await dropTestDatabase(admin, other)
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

describe("dropping a run's own database", () => {
  it('writes a forced-drop file next to the run record when a connection was still open, and none when the database dropped cleanly', async () => {
    const [forced, clean] = [uniqueDatabaseName('szechuan_run'), uniqueDatabaseName('szechuan_run')]
    const files = [rawPath('lab-tests', `${forced}-forced-drop`), rawPath('lab-tests', `${clean}-forced-drop`)]
    onTestFinished(() => {
      for (const file of files) rmSync(file, { force: true })
      const day = dirname(rawPath('lab-tests', forced))
      for (const directory of [day, dirname(day)]) rmdirSync(directory)
    })
    for (const name of [forced, clean]) await createDatabase(admin, name)
    const connected = Promise.withResolvers<undefined>()
    const holding = withClient(databaseUrl(admin, forced), async (client) => {
      connected.resolve(undefined)
      await client.query('SELECT pg_sleep(30)')
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    await connected.promise

    await dropRunDatabase(admin, 'lab-tests', forced)
    await dropRunDatabase(admin, 'lab-tests', clean)

    expect(files.map((file) => existsSync(file))).toEqual([true, false])
    expect(await holding).toMatchObject({ code: '57P01' })
  })
})

describe("creating a run's drop", () => {
  it('gives a redis drop its slots 1 to N and no counter, and a counter drop its counter and no slots', async () => {
    const name = testDatabaseName('szechuan_test')
    await createDatabase(admin, name, testTemplate())
    onTestFinished(() => dropTestDatabase(admin, name))
    const url = databaseUrl(admin, name)
    const settings = { stock: 3, holdSeconds: 10, sellingSeconds: 60 }

    const redis = await createDrop(url, { approach: 'redis', ...settings })
    const update = await createDrop(url, { approach: 'update', ...settings })

    const rows = await withClient(url, async (db) => ({
      slots: (await db.query<{ drop_id: string; slot: number }>('SELECT drop_id, slot FROM drop_slots ORDER BY drop_id, slot')).rows,
      counters: (await db.query<{ drop_id: string; available: number }>('SELECT drop_id, available FROM drop_stock')).rows,
    }))
    expect(rows.slots.map((row) => [Number(row.drop_id), row.slot])).toEqual([
      [redis.id, 1],
      [redis.id, 2],
      [redis.id, 3],
    ])
    expect(rows.counters.map((row) => [Number(row.drop_id), row.available])).toEqual([[update.id, 3]])
  })
})

describe("reading a run's connections", () => {
  it("counts the client backends connected to the run database when the database's clock reaches the given moment, not when it was asked", async () => {
    const name = testDatabaseName('szechuan_test')
    await createDatabase(admin, name)
    onTestFinished(() => dropTestDatabase(admin, name))
    const url = databaseUrl(admin, name)
    const [clock] = (await withClient(admin, (db) => db.query<{ soon: Date }>("SELECT clock_timestamp() + interval '3 seconds' AS soon"))).rows
    if (!clock) throw new Error('reading the database clock returned no row')

    const counting = clientBackendsAt(admin, name, clock.soon.getTime())
    await sleep(1000)
    const backends = await withClient(url, () => withClient(url, () => counting))

    expect(backends).toBe(2)
  })

  it('keeps a read whose connection failed as could not be read, so it never fails the run', async () => {
    const failingAdmin = databaseUrl(admin, uniqueDatabaseName('szechuan_missing'))

    expect(await clientBackendsAt(failingAdmin, uniqueDatabaseName('szechuan_run'), 0)).toMatch(/^could not be read: /)
  })
})
