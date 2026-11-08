import { type Backends, clientAddresses } from './backends.ts'

const inBurstAfterStartMs = 1000

export interface ProxyPath {
  proxy: string
  inBurst: Backends | string
  atLoadEnd: Backends | string
}

export async function readPath(admin: string, database: string, proxy: string, startsAt: number, loadEnded: Promise<unknown>): Promise<ProxyPath> {
  const inBurst = clientAddresses(admin, database, startsAt + inBurstAfterStartMs)
  const atLoadEnd = loadEnded.catch(() => undefined).then(() => clientAddresses(admin, database))
  return { proxy, inBurst: await inBurst, atLoadEnd: await atLoadEnd }
}

function readProblems(when: string, backends: Backends | string, proxy: string): string[] {
  if (typeof backends === 'string') return [`the run database's client addresses ${when} ${backends}`]
  const strangers = Object.entries(backends).filter(([address]) => address !== proxy)
  return [
    ...strangers.map(([address, count]) => `${String(count)} backends of the run database came from ${address} ${when}, not through the proxy at ${proxy}`),
    ...((backends[proxy] ?? 0) === 0 ? [`no backend of the run database came through the proxy at ${proxy} ${when}`] : []),
  ]
}

export function pathProblems({ proxy, inBurst, atLoadEnd }: ProxyPath): string[] {
  return [...readProblems('in the burst', inBurst, proxy), ...readProblems('at the end of the load', atLoadEnd, proxy)]
}
