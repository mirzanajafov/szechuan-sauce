import { createHmac, timingSafeEqual } from 'node:crypto'
import type { SessionKey, SessionKeys } from '../config.ts'

export class SignedTokens {
  private readonly signing: SessionKey
  private readonly secrets: ReadonlyMap<string, Buffer>

  constructor(keys: SessionKeys) {
    this.signing = keys[0]
    this.secrets = new Map(keys.map((key) => [key.id, key.secret]))
  }

  sign(purpose: string, claims: object): string {
    const payload = Buffer.from(JSON.stringify({ purpose, ...claims })).toString('base64url')
    const signed = `${this.signing.id}.${payload}`
    return `${signed}.${mac(this.signing.secret, signed)}`
  }

  verify(purpose: string, token: string): object | undefined {
    const [keyId, payload, signature, ...rest] = token.split('.')
    if (keyId === undefined || payload === undefined || signature === undefined || rest.length > 0) return undefined
    const secret = this.secrets.get(keyId)
    if (!secret) return undefined
    const expected = Buffer.from(mac(secret, `${keyId}.${payload}`))
    const given = Buffer.from(signature)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
    const value: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (typeof value !== 'object' || value === null || !('purpose' in value) || value.purpose !== purpose) return undefined
    return value
  }
}

function mac(secret: Buffer, signed: string): string {
  return createHmac('sha256', secret).update(signed).digest('base64url')
}
