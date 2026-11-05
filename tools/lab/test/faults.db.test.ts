import { createDatabase, databaseUrl, dropDatabase, testAdminUrl as admin, testDatabaseName, withClient } from '@szechuan/db'
import { describe, expect, it, onTestFinished } from 'vitest'
import { lockHolder } from '../src/faults.ts'

async function aDatabase(): Promise<{ name: string; as: (applicationName: string) => string }> {
  const name = testDatabaseName('szechuan_test')
  await createDatabase(admin, name)
  onTestFinished(() => dropDatabase(admin, name))
  return { name, as: (applicationName) => `${databaseUrl(admin, name)}?application_name=${encodeURIComponent(applicationName)}` }
}

describe("finding the worker that holds a run's drop", () => {
  it('names the host and the backend of the connection holding the advisory lock, not a standby named like it, and nothing when no one holds it', async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('slots 7 szechuan-lab-worker-1'), () =>
        withClient(database.as('slots 7 szechuan-lab-worker-2'), async (holder) => {
          expect(await lockHolder(db, database.name)).toBeUndefined()
          await holder.query('SELECT pg_advisory_lock(1)')
          const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')

          expect(await lockHolder(db, database.name)).toEqual({ pid: rows[0]?.pid, host: 'szechuan-lab-worker-2', statementRunning: false })
        }),
      ),
    )
  })

  it('says whether the holder is in the middle of a statement, which keeps its lock until the statement ends', async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('queue 7 szechuan-lab-worker-1'), async (holder) => {
        const sleeping = holder.query('SELECT pg_advisory_lock(1), pg_sleep(2)')

        await expect.poll(() => lockHolder(db, database.name), { timeout: 1500 }).toMatchObject({ statementRunning: true })
        await sleeping
      }),
    )
  })

  it('refuses to pick one of two holders, since a run has one drop and one keeper', async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('slots 7 szechuan-lab-worker-1'), (first) =>
        withClient(database.as('slots 8 szechuan-lab-worker-2'), async (second) => {
          await first.query('SELECT pg_advisory_lock(1)')
          await second.query('SELECT pg_advisory_lock(2)')

          await expect(lockHolder(db, database.name)).rejects.toThrow('2 connections hold advisory locks')
        }),
      ),
    )
  })
})
