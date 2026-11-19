import { lookup } from 'node:dns/promises'

export type Admission = 'proxy' | 'local' | 'refused'

const loopback = new Set(['127.0.0.1', '::1'])

const plain = (address: string) => address.replace(/^::ffff:/, '')

export function admissionOf(peer: string | undefined, proxies: ReadonlySet<string>): Admission {
  if (peer === undefined) return 'refused'
  const address = plain(peer)
  if (loopback.has(address)) return 'local'
  return proxies.has(address) ? 'proxy' : 'refused'
}

const resolved = async (host: string) => (await lookup(host, { all: true })).map((entry) => entry.address)

export function edgeProxies(host: string, everyMs = 5000, resolve: (host: string) => Promise<string[]> = resolved): () => Promise<ReadonlySet<string>> {
  let known: { at: number; addresses: ReadonlySet<string> } | undefined
  return async () => {
    const now = Date.now()
    if (known && now - known.at < everyMs) return known.addresses
    const addresses = await resolve(host).catch(() => [])
    known = { at: now, addresses: new Set(addresses.map(plain)) }
    return known.addresses
  }
}
