import { lookup } from 'node:dns/promises'

export type Admission = 'proxy' | 'local' | 'refused'

export type Resolve = (host: string) => Promise<string[]>

const loopback = new Set(['127.0.0.1', '::1'])

const plain = (address: string) => address.replace(/^::ffff:/, '')

const resolved: Resolve = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address)

const isGone = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOTFOUND'

export class EdgeProxy {
  private readonly host: string
  private readonly resolve: Resolve
  private addresses: ReadonlySet<string> = new Set()
  private lookingUp: Promise<void> | undefined

  constructor(host: string, resolve: Resolve = resolved) {
    this.host = host
    this.resolve = resolve
  }

  lookUp(): Promise<void> {
    this.lookingUp ??= this.resolve(this.host)
      .then((addresses) => {
        this.addresses = new Set(addresses.map(plain))
      })
      .catch((error: unknown) => {
        if (isGone(error)) this.addresses = new Set()
      })
      .finally(() => {
        this.lookingUp = undefined
      })
    return this.lookingUp
  }

  async admissionOf(peer: string | undefined): Promise<Admission> {
    if (peer === undefined) return 'refused'
    const address = plain(peer)
    if (loopback.has(address)) return 'local'
    if (!this.addresses.has(address)) await this.lookUp()
    return this.addresses.has(address) ? 'proxy' : 'refused'
  }
}
