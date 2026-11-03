import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { withClient } from '@szechuan/db'

type TestDatabaseKind = 'szechuan_test' | 'szechuan_shadow'

type LeftoverCleanup = { kind: 'skipped'; host: string } | { kind: 'cleaned'; dropped: string[] }

const stamped = /^szechuan_(?:test|shadow)_(\d{10})_[0-9a-f]{32}$/
const leftoverAfterMs = 60 * 60_000
const localHosts = new Set(['localhost', '127.0.0.1'])
const objectInUse = '55006'

export function testDatabaseName(kind: TestDatabaseKind, now = new Date()): string {
  return `${kind}_${String(Math.floor(now.getTime() / 1000))}_${randomUUID().replaceAll('-', '')}`
}

export async function dropLeftoverTestDatabases(adminUrl: string, now: Date): Promise<LeftoverCleanup> {
  const { hostname } = new URL(adminUrl)
  if (!localHosts.has(hostname)) return { kind: 'skipped', host: hostname }
  return withClient(adminUrl, async (admin) => {
    const { rows } = await admin.query<{ datname: string }>(
      'SELECT datname FROM pg_database d WHERE NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname)',
    )
    const dropped: string[] = []
    for (const { datname } of rows) {
      const createdSecond = stamped.exec(datname)?.[1]
      if (createdSecond === undefined || Number(createdSecond) * 1000 >= now.getTime() - leftoverAfterMs) continue
      try {
        await admin.query("SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND slot_type = 'logical' AND NOT active", [
          datname,
        ])
        await admin.query(`DROP DATABASE ${pg.escapeIdentifier(datname)}`)
        dropped.push(datname)
      } catch (error) {
        if (!(error instanceof pg.DatabaseError && error.code === objectInUse)) throw error
      }
    }
    return { kind: 'cleaned', dropped }
  })
}
