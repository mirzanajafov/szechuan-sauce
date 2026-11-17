import { createHmac, timingSafeEqual } from 'node:crypto'
import type { SessionKeys } from '../config.ts'

export type Purpose = 'session' | 'challenge' | 'ticket' | 'admission'

type PurposeKeys = Readonly<Record<Purpose, Buffer>>

export const derivedKey = (secret: Buffer, use: string): Buffer => createHmac('sha256', secret).update(`szechuan ${use}`).digest()

function purposeKeysOf(secret: Buffer): PurposeKeys {
  const derived = (purpose: Purpose) => derivedKey(secret, `token ${purpose}`)
  return { session: derived('session'), challenge: derived('challenge'), ticket: derived('ticket'), admission: derived('admission') }
}

export class SignedTokens {
  private readonly signing: { id: string; keys: PurposeKeys }
  private readonly verifying: ReadonlyMap<string, PurposeKeys>

  constructor(keys: SessionKeys) {
    this.signing = { id: keys[0].id, keys: purposeKeysOf(keys[0].secret) }
    this.verifying = new Map(keys.map((key) => [key.id, purposeKeysOf(key.secret)]))
  }

  sign(purpose: Purpose, claims: object): string {
    const payload = Buffer.from(JSON.stringify({ ...claims, purpose })).toString('base64url')
    const signed = `${this.signing.id}.${payload}`
    return `${signed}.${mac(this.signing.keys[purpose], signed)}`
  }

  verify(purpose: Purpose, token: string): object | undefined {
    const [keyId, payload, signature, ...rest] = token.split('.')
    if (keyId === undefined || payload === undefined || signature === undefined || rest.length > 0) return undefined
    const keys = this.verifying.get(keyId)
    if (!keys) return undefined
    const expected = Buffer.from(mac(keys[purpose], `${keyId}.${payload}`))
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
