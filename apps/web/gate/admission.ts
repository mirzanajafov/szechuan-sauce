import { lookup } from 'node:dns/promises'

export type Admission = 'proxy' | 'local' | 'refused'

export type Resolve = (host: string) => Promise<string[]>

const trustFoundAddressesForMs = 30_000

const lookUpForStrangersEveryMs = 1000

const loopback = new Set(['127.0.0.1', '::1'])

const plain = (address: string) => address.replace(/^::ffff:/, '')

const resolved: Resolve = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address)

const failureOf = (error: unknown) => (error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : String(error))

export class EdgeProxy {
  private readonly host: string
  private readonly resolve: Resolve
  private addresses: ReadonlySet<string> = new Set()
  private foundAt = -Infinity
  private lookupStartedAt = -Infinity
  private lookingUp: Promise<void> | undefined
  private lastFailure: string | undefined

  constructor(host: string, resolve: Resolve = resolved) {
    this.host = host
    this.resolve = resolve
  }

  lookUp(): Promise<void> {
    this.lookingUp ??= this.find().finally(() => {
      this.lookingUp = undefined
    })
    return this.lookingUp
  }

  async admissionOf(peer: string | undefined): Promise<Admission> {
    if (peer === undefined) return 'refused'
    const address = plain(peer)
    if (loopback.has(address)) return 'local'
    if (this.trusts(address)) return 'proxy'
    if (this.lookingUp !== undefined || Date.now() - this.lookupStartedAt < lookUpForStrangersEveryMs) return 'refused'
    await this.lookUp()
    return this.trusts(address) ? 'proxy' : 'refused'
  }

  private trusts(address: string): boolean {
    return this.addresses.has(address) && Date.now() - this.foundAt < trustFoundAddressesForMs
  }

  private async find(): Promise<void> {
    const startedAt = Date.now()
    this.lookupStartedAt = startedAt
    try {
      const addresses = await this.resolve(this.host)
      this.addresses = new Set(addresses.map(plain))
      this.foundAt = startedAt
      this.lastFailure = undefined
    } catch (error) {
      const failure = failureOf(error)
      if (failure === 'ENOTFOUND') {
        this.addresses = new Set()
      } else if (failure !== this.lastFailure) {
        console.warn(`looking up ${this.host} failed with ${failure}, so its last addresses stay trusted for ${String(trustFoundAddressesForMs)} ms at most`)
      }
      this.lastFailure = failure
    }
  }
}
