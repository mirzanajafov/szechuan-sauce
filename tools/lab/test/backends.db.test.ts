import { setTimeout as sleep } from 'node:timers/promises'
import { createDatabase, databaseUrl, dropTestDatabase, testAdminUrl as admin, testDatabaseName, uniqueDatabaseName, withClient } from '@szechuan/db'
import { describe, expect, it, onTestFinished } from 'vitest'
import { clientAddresses, clientBackendsAt } from '../src/backends.ts'

async function aDatabaseAndASoonMoment(seconds: number): Promise<{ name: string; url: string; soon: number }> {
  const name = testDatabaseName('szechuan_test')
  await createDatabase(admin, name)
  onTestFinished(() => dropTestDatabase(admin, name))
  const [clock] = (await withClient(admin, (db) => db.query<{ soon: Date }>('SELECT clock_timestamp() + make_interval(secs => $1) AS soon', [seconds]))).rows
  if (!clock) throw new Error('reading the database clock returned no row')
  return { name, url: databaseUrl(admin, name), soon: clock.soon.getTime() }
}

describe("reading a run's connections", () => {
  it("counts the client backends connected to the run database when the database's clock reaches the given moment, not when it was asked", async () => {
    const { name, url, soon } = await aDatabaseAndASoonMoment(3)

    const counting = clientBackendsAt(admin, name, soon)
    await sleep(1000)
    const backends = await withClient(url, () => withClient(url, () => counting))

    expect(backends).toBe(2)
  })

  it('counts them by the address Postgres sees for each, so a run can tell which came through its proxy', async () => {
    const { name, url, soon } = await aDatabaseAndASoonMoment(2)

    const counting = clientAddresses(admin, name, soon)
    await sleep(500)
    const { own, counted } = await withClient(url, (first) =>
      withClient(url, async () => {
        const [connection] = (await first.query<{ address: string }>("SELECT coalesce(host(inet_client_addr()), 'local') AS address")).rows
        return { own: connection?.address, counted: await counting }
      }),
    )

    if (own === undefined) throw new Error('the connection read no address of its own')
    expect(counted).toEqual({ [own]: 2 })
  })

  it('keeps a read whose connection failed as could not be read, so it never fails the run', async () => {
    const failingAdmin = databaseUrl(admin, uniqueDatabaseName('szechuan_missing'))

    expect(await clientBackendsAt(failingAdmin, uniqueDatabaseName('szechuan_run'), 0)).toMatch(/^could not be read: /)
  })
})
