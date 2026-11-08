import { withClient } from '@szechuan/db'
import { unread } from './output.ts'

export type Backends = Record<string, number>

const inBurstAfterStartMs = 1000

export interface ProxyPath {
  proxy: string
  gateway: string
  inBurst: Backends | string
  atLoadEnd: Backends | string
}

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

export async function readPath(
  admin: string,
  database: string,
  { address, gateway }: { address: string; gateway: string },
  startsAt: number,
  loadEnded: Promise<unknown>,
): Promise<ProxyPath> {
  const inBurst = clientAddresses(admin, database, startsAt + inBurstAfterStartMs)
  const atLoadEnd = loadEnded.catch(() => undefined).then(() => clientAddresses(admin, database))
  return { proxy: address, gateway, inBurst: await inBurst, atLoadEnd: await atLoadEnd }
}

function readProblems(when: string, backends: Backends | string, proxy: string, gateway: string): string[] {
  if (typeof backends === 'string') return [`the run database's client addresses ${when} ${backends}`]
  const strangers = Object.entries(backends).filter(([address]) => address !== proxy && address !== gateway)
  return [
    ...strangers.map(
      ([address, count]) =>
        `${String(count)} backends of the run database came from ${address} ${when}, neither through the proxy at ${proxy} nor from the lab itself through ${gateway}`,
    ),
    ...((backends[proxy] ?? 0) === 0 ? [`no backend of the run database came through the proxy at ${proxy} ${when}`] : []),
  ]
}

export function pathProblems({ proxy, gateway, inBurst, atLoadEnd }: ProxyPath): string[] {
  return [...readProblems('in the burst', inBurst, proxy, gateway), ...readProblems('at the end of the load', atLoadEnd, proxy, gateway)]
}
