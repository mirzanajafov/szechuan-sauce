import { setTimeout as sleep } from 'node:timers/promises'
import { createDatabase, databaseUrl, dropTestDatabase, testAdminUrl as admin, testDatabaseName, withClient } from '@szechuan/db'
import { describe, expect, it, onTestFinished } from 'vitest'
import { clientAddresses } from '../src/proxy-path.ts'

describe("reading where a run database's connections come from", () => {
  it("counts the client backends by the address Postgres sees for them, when the database's clock reaches the given moment, not when it was asked", async () => {
    const name = testDatabaseName('szechuan_test')
    await createDatabase(admin, name)
    onTestFinished(() => dropTestDatabase(admin, name))
    const url = databaseUrl(admin, name)
    const [clock] = (await withClient(admin, (db) => db.query<{ soon: Date }>("SELECT clock_timestamp() + interval '2 seconds' AS soon"))).rows
    if (!clock) throw new Error('reading the database clock returned no row')

    const counting = clientAddresses(admin, name, clock.soon.getTime())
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
})
