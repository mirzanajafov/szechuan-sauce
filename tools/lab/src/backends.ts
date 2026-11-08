import { withClient } from '@szechuan/db'
import { unread } from './output.ts'

export type Backends = Record<string, number>

export function clientAddresses(admin: string, database: string, at?: number): Promise<Backends | string> {
  return withClient(admin, async (db) => {
    if (at !== undefined) await db.query('SELECT pg_sleep_until($1)', [new Date(at)])
    const { rows } = await db.query<{ address: string; backends: number }>(
      `SELECT coalesce(host(client_addr), 'local') AS address, count(*)::int AS backends
       FROM pg_stat_activity WHERE datname = $1 AND backend_type = 'client backend'
       GROUP BY 1 ORDER BY 1`,
      [database],
    )
    return Object.fromEntries(rows.map(({ address, backends }) => [address, backends]))
  }).catch(unread)
}

export async function clientBackendsAt(admin: string, database: string, at: number): Promise<number | string> {
  const addresses = await clientAddresses(admin, database, at)
  return typeof addresses === 'string' ? addresses : Object.values(addresses).reduce((total, backends) => total + backends, 0)
}
