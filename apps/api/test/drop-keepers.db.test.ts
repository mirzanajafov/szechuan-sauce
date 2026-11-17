import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type pg from 'pg'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Database } from '../src/database/database.ts'
import { DropKeepers, keeperName } from '../src/drops/drop-keepers.ts'
import { databaseConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { until } from './support/until.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
  return () => db.drop()
})

const channel = 'keepers_woken'

interface Counted {
  notifications: number
}

function aWorkersKeepers(lock: string) {
  const database = new Database(databaseConfig(db.url))
  const keepers = new DropKeepers<Counted>(database, {
    lock,
    fresh: () => ({ notifications: 0 }),
    notifications: {
      channel,
      notified: (keeper) => {
        keeper.notifications += 1
      },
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
    keeperName(lock, dropId),
  ])
  return rows[0]?.count ?? 0
}

async function passes(keepers: DropKeepers<Counted>, dropId: number): Promise<{ ran: boolean; failure: string | undefined }> {
  let ran = false
  const failure = await keepers.keep(dropId, () => {
    ran = true
    return Promise.resolve()
  })
  return { ran, failure }
}

async function aHolder(keepers: DropKeepers<Counted>, dropId: number): Promise<{ ended: Promise<void> }> {
  let held: pg.Client | undefined
  await keepers.keep(dropId, (keeper) => {
    held = keeper.client
    return Promise.resolve()
  })
  if (!held) throw new Error(`the keeper ran no pass for drop ${String(dropId)}`)
  const client = held
  return {
    ended: new Promise((resolve) => {
      client.once('end', () => {
        resolve()
      })
    }),
  }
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

  it('name the connection holding a drop after the lock, the drop and the host, so Postgres shows which process keeps it', async () => {
    const lock = `keep_${randomUUID().slice(0, 8)}`
    await aHolder(aWorkersKeepers(lock), 1)

    const { rows } = await db.pool.query<{ name: string }>(
      `SELECT a.application_name AS name FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND l.locktype = 'advisory' AND l.granted
       WHERE starts_with(a.application_name, $1)`,
      [`${lock} `],
    )
    expect(rows).toEqual([{ name: `${lock} 1 ${hostname()}` }])
  })

  it('let a holder whose connection died fail once and let go, and the standby take the drop on its next pass', async () => {
    const lock = `keep_${randomUUID().slice(0, 8)}`
    const holder = aWorkersKeepers(lock)
    const standby = aWorkersKeepers(lock)
    const { ended } = await aHolder(holder, 1)
    expect(await passes(standby, 1)).toEqual({ ran: false, failure: undefined })

    await db.pool.query(
      `SELECT pg_terminate_backend(a.pid) FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND l.locktype = 'advisory' AND l.granted
       WHERE a.application_name = $1`,
      [keeperName(lock, 1)],
    )
    await ended

    expect(await passes(standby, 1)).toEqual({ ran: true, failure: undefined })
    expect(await passes(holder, 1)).toEqual({ ran: false, failure: 'drop 1 (the connection holding its lock ended)' })
    expect(await passes(holder, 1)).toEqual({ ran: false, failure: undefined })
  })

  it('let a holder whose connection dies in the middle of a pass go on its next pass, and take the drop again on the one after', async () => {
    const lock = `keep_${randomUUID().slice(0, 8)}`
    const holder = aWorkersKeepers(lock)
    const { ended } = await aHolder(holder, 1)

    const interrupted = holder.keep(1, async (keeper) => {
      await keeper.client.query('SET statement_timeout = 0')
      await keeper.client.query('SELECT pg_sleep(30)')
    })
    await until('the pass to be sleeping in its query', async () => {
      const { rows } = await db.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND state = 'active' AND query LIKE 'SELECT pg_sleep%'",
        [keeperName(lock, 1)],
      )
      return rows.length === 1
    })
    await db.pool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [keeperName(lock, 1)])

    expect(await interrupted).toBe('drop 1 (terminating connection due to administrator command)')
    await ended
    expect(await passes(holder, 1)).toEqual({ ran: false, failure: 'drop 1 (the connection holding its lock ended)' })
    expect(await passes(holder, 1)).toEqual({ ran: true, failure: undefined })
  })

  it('wake a keeper only on notifications that name its own drop', async () => {
    const keepers = aWorkersKeepers(`keep_${randomUUID().slice(0, 8)}`)
    await passes(keepers, 1)
    await passes(keepers, 2)
    const notificationsOf = async (dropId: number) => {
      let count = 0
      const failure = await keepers.keep(dropId, async (keeper) => {
        await keeper.client.query('SELECT 1')
        count = keeper.notifications
      })
      if (failure) throw new Error(failure)
      return count
    }

    await db.pool.query('SELECT pg_notify($1, $2), pg_notify($1, $3)', [channel, '2', '1'])

    await until('both keepers to hear a notification', async () => (await notificationsOf(1)) > 0 && (await notificationsOf(2)) > 0)
    expect([await notificationsOf(1), await notificationsOf(2)]).toEqual([1, 1])
  })

  it('let go of the drops no longer listed, and close their connections', async () => {
    const lock = `keep_${randomUUID().slice(0, 8)}`
    const keepers = aWorkersKeepers(lock)
    await passes(keepers, 1)
    await passes(keepers, 2)

    await keepers.keepOnly(new Set([2]))

    await until('the connection of drop 1 to close', async () => (await connectionsOf(lock, 1)) === 0)
    expect(await connectionsOf(lock, 2)).toBe(1)
  })
})
