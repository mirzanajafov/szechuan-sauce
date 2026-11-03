import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Database } from '../src/database/database.ts'
import { DropKeepers } from '../src/drops/drop-keepers.ts'
import { databaseConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { until } from './support/until.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
  return () => db.drop()
})

const channel = 'keepers_woken'

function aWorkersKeepers(lock: string) {
  const database = new Database(databaseConfig(db.url))
  const keepers = new DropKeepers<{ woken: boolean }>(database, {
    lock,
    channel,
    fresh: () => ({ woken: false }),
    notified: (keeper) => {
      keeper.woken = true
    },
  })
  onTestFinished(async () => {
    await keepers.letGoAll()
    await database.onApplicationShutdown()
  })
  return keepers
}

async function connectionsOf(lock: string, dropId: number): Promise<number> {
  const { rows } = await db.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = $1', [
    `${lock} ${String(dropId)}`,
  ])
  return rows[0]?.count ?? 0
}

async function passes(keepers: DropKeepers<{ woken: boolean }>, dropId: number): Promise<{ ran: boolean; failure: string | undefined }> {
  let ran = false
  const failure = await keepers.keep(dropId, () => {
    ran = true
    return Promise.resolve()
  })
  return { ran, failure }
}

describe('the keepers of drops', () => {
  it('let one keeper hold a drop at a time, and run a pass only while it holds the drop', async () => {
    const lock = `keep_${randomUUID().slice(0, 8)}`
    const first = aWorkersKeepers(lock)
    const second = aWorkersKeepers(lock)

    expect(await passes(first, 1)).toEqual({ ran: true, failure: undefined })
    expect(await passes(second, 1)).toEqual({ ran: false, failure: undefined })
    expect(await passes(second, 2)).toEqual({ ran: true, failure: undefined })
  })

  it('let a holder whose connection died fail once and let go, and the standby take the drop on its next pass', async () => {
    const lock = `keep_${randomUUID().slice(0, 8)}`
    const holder = aWorkersKeepers(lock)
    const standby = aWorkersKeepers(lock)
    await passes(holder, 1)
    await passes(standby, 1)

    await db.pool.query(
      `SELECT pg_terminate_backend(a.pid) FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND l.locktype = 'advisory' AND l.granted
       WHERE a.application_name = $1`,
      [`${lock} 1`],
    )
    await until('the holder to see its connection end', async () => (await connectionsOf(lock, 1)) === 1)

    expect(await passes(standby, 1)).toEqual({ ran: true, failure: undefined })
    expect(await passes(holder, 1)).toEqual({ ran: false, failure: 'drop 1 (the connection holding its lock ended)' })
    expect(await passes(holder, 1)).toEqual({ ran: false, failure: undefined })
  })

  it('wake a keeper only on notifications that name its own drop', async () => {
    const keepers = aWorkersKeepers(`keep_${randomUUID().slice(0, 8)}`)
    await passes(keepers, 1)
    await passes(keepers, 2)

    await db.pool.query('SELECT pg_notify($1, $2)', [channel, '2'])

    const woken = async (dropId: number) => {
      let seen = false
      await keepers.keep(dropId, (keeper) => {
        seen = keeper.woken
        return Promise.resolve()
      })
      return seen
    }
    await until('the notification to reach drop 2', () => woken(2))
    expect(await woken(1)).toBe(false)
  })

  it('let go of the drops no longer listed, and close their connections', async () => {
    const lock = `keep_${randomUUID().slice(0, 8)}`
    const keepers = aWorkersKeepers(lock)
    await passes(keepers, 1)
    await passes(keepers, 2)

    await keepers.keepOnly(new Set([2]))

    expect([await connectionsOf(lock, 1), await connectionsOf(lock, 2)]).toEqual([0, 1])
  })

  it('open one connection for a drop however many passes start at once, so no lost connection keeps its lock', async () => {
    const lock = `keep_${randomUUID().slice(0, 8)}`
    const keepers = aWorkersKeepers(lock)

    await Promise.all([passes(keepers, 1), passes(keepers, 1), passes(keepers, 1)])
    await keepers.letGoAll()

    expect(await connectionsOf(lock, 1)).toBe(0)
    expect(await passes(aWorkersKeepers(lock), 1)).toEqual({ ran: true, failure: undefined })
  })
})
