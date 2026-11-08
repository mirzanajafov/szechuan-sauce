import { setTimeout as sleep } from 'node:timers/promises'
import { createDatabase, databaseUrl, dropTestDatabase, testAdminUrl as admin, testDatabaseName, withClient } from '@szechuan/db'
import { describe, expect, it, onTestFinished } from 'vitest'
import { readPath } from '../src/proxy-path.ts'

describe("reading a proxied run's path", () => {
  it('reads the backends a second after the start by the database clock, and again only once the load has ended', async () => {
    const name = testDatabaseName('szechuan_test')
    await createDatabase(admin, name)
    onTestFinished(() => dropTestDatabase(admin, name))
    const url = databaseUrl(admin, name)
    const [clock] = (await withClient(admin, (db) => db.query<{ at: Date }>('SELECT clock_timestamp() AS at'))).rows
    if (!clock) throw new Error('reading the database clock returned no row')
    const load = Promise.withResolvers<undefined>()

    const reading = readPath(admin, name, '172.30.0.3', clock.at.getTime() - 500, load.promise)
    await sleep(150)
    const { own, path } = await withClient(url, async (first) => {
      const [connection] = (await first.query<{ address: string }>("SELECT coalesce(host(inet_client_addr()), 'local') AS address")).rows
      await sleep(750)
      return withClient(url, async () => {
        load.resolve(undefined)
        return { own: connection?.address, path: await reading }
      })
    })

    if (own === undefined) throw new Error('the connection read no address of its own')
    expect(path).toEqual({ proxy: '172.30.0.3', inBurst: { [own]: 1 }, atLoadEnd: { [own]: 2 } })
  })
})
