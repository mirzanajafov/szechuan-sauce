import { createHmac, timingSafeEqual } from 'node:crypto'
import type { SessionKey, SessionKeys } from '../config.ts'

const purposeKey = (secret: Buffer, purpose: string): Buffer => createHmac('sha256', secret).update(`szechuan token ${purpose}`).digest()

export class SignedTokens {
  private readonly signing: SessionKey
  private readonly secrets: ReadonlyMap<string, Buffer>
  private readonly purposeKeys = new Map<string, Buffer>()

  constructor(keys: SessionKeys) {
    this.signing = keys[0]
    this.secrets = new Map(keys.map((key) => [key.id, key.secret]))
  }

  private keyFor(keyId: string, secret: Buffer, purpose: string): Buffer {
    const name = `${keyId} ${purpose}`
    const known = this.purposeKeys.get(name)
    if (known) return known
    const derived = purposeKey(secret, purpose)
    this.purposeKeys.set(name, derived)
    return derived
  }

  sign(purpose: string, claims: object): string {
    const payload = Buffer.from(JSON.stringify({ ...claims, purpose })).toString('base64url')
    const signed = `${this.signing.id}.${payload}`
    return `${signed}.${mac(this.keyFor(this.signing.id, this.signing.secret, purpose), signed)}`
  }

  verify(purpose: string, token: string): object | undefined {
    const [keyId, payload, signature, ...rest] = token.split('.')
    if (keyId === undefined || payload === undefined || signature === undefined || rest.length > 0) return undefined
    const secret = this.secrets.get(keyId)
    if (!secret) return undefined
    const expected = Buffer.from(mac(this.keyFor(keyId, secret, purpose), `${keyId}.${payload}`))
    const given = Buffer.from(signature)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
    const value: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (typeof value !== 'object' || value === null || !('purpose' in value) || value.purpose !== purpose) return undefined
    return value
  }
}

function mac(key: Buffer, signed: string): string {
  return createHmac('sha256', key).update(signed).digest('base64url')
}
