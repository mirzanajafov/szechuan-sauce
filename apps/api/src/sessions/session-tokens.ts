import { createHmac, timingSafeEqual } from 'node:crypto'
import type { SessionKey, SessionKeys } from '../config.ts'

export interface SessionClaims {
  sessionId: string
  accountId: string
}

const purpose = 'session'

export class SessionTokens {
  private readonly signing: SessionKey
  private readonly secrets: ReadonlyMap<string, Buffer>

  constructor(keys: SessionKeys) {
    this.signing = keys[0]
    this.secrets = new Map(keys.map((key) => [key.id, key.secret]))
  }

  sign(claims: SessionClaims): string {
    const payload = Buffer.from(JSON.stringify({ purpose, sessionId: claims.sessionId, accountId: claims.accountId })).toString('base64url')
    const signed = `${this.signing.id}.${payload}`
    return `${signed}.${mac(this.signing.secret, signed)}`
  }

  verify(token: string): SessionClaims | undefined {
    const [keyId, payload, signature, ...rest] = token.split('.')
    if (keyId === undefined || payload === undefined || signature === undefined || rest.length > 0) return undefined
    const secret = this.secrets.get(keyId)
    if (!secret) return undefined
    const expected = Buffer.from(mac(secret, `${keyId}.${payload}`))
    const given = Buffer.from(signature)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
    return parseClaims(Buffer.from(payload, 'base64url').toString('utf8'))
  }
}

function mac(secret: Buffer, signed: string): string {
  return createHmac('sha256', secret).update(signed).digest('base64url')
}

function parseClaims(json: string): SessionClaims | undefined {
  const value: unknown = JSON.parse(json)
  if (typeof value !== 'object' || value === null) return undefined
  if (!('purpose' in value) || value.purpose !== purpose) return undefined
  if (!('sessionId' in value) || typeof value.sessionId !== 'string') return undefined
  if (!('accountId' in value) || typeof value.accountId !== 'string') return undefined
  return { sessionId: value.sessionId, accountId: value.accountId }
}
