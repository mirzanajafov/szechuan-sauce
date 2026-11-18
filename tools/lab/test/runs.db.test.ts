import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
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
import { repo } from '../src/repo.ts'
import { clearRuns, createDrop, dropRunDatabase, leadSeconds, roomLeadSeconds, roomOpensSeconds } from '../src/runs.ts'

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
      rmSync(join(repo, 'bench/raw/lab-tests'), { recursive: true, force: true })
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

  it('makes a room drop 80 s ahead with its room open for the last 60 s before the start and its admission rate, and a drop without a room 15 s ahead, open at its start', async () => {
    const name = testDatabaseName('szechuan_test')
    await createDatabase(admin, name, testTemplate())
    onTestFinished(() => dropTestDatabase(admin, name))
    const url = databaseUrl(admin, name)
    const settings = { approach: 'update', stock: 3, holdSeconds: 10, sellingSeconds: 60 } as const

    const roomed = await createDrop(url, { ...settings, admissionRate: 800 })
    const plain = await createDrop(url, settings)

    const { rows } = await withClient(url, (db) =>
      db.query<{ id: string; room: boolean; created_at: Date; opens_at: Date; starts_at: Date; admission_rate: number | null }>(
        'SELECT id, room, created_at, opens_at, starts_at, admission_rate FROM drops ORDER BY id',
      ),
    )
    expect(
      rows.map((row) => [
        Number(row.id),
        row.room,
        Math.round((row.starts_at.getTime() - row.created_at.getTime()) / 1000),
        row.starts_at.getTime() - row.opens_at.getTime(),
        row.admission_rate,
      ]),
    ).toEqual([
      [roomed.id, true, roomLeadSeconds, roomOpensSeconds * 1000, 800],
      [plain.id, false, leadSeconds, 0, null],
    ])
  })
})
