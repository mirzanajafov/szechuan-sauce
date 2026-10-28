import { createHmac, timingSafeEqual } from 'node:crypto'

export interface SessionKey {
  id: string
  secret: Buffer
}

export type SessionKeys = readonly [SessionKey, ...SessionKey[]]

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

export function parseSessionKeys(value: string): SessionKeys {
  const keys = value.split(',').map((entry) => {
    const [id, encoded, ...rest] = entry.split(':')
    const secret = Buffer.from(encoded ?? '', 'base64')
    if (!id || !/^[a-z0-9]+$/.test(id) || rest.length > 0 || secret.length < 32) {
      throw new Error('SESSION_KEYS must be a comma-separated list of id:secret entries, each secret base64 of at least 32 bytes')
    }
    return { id, secret }
  })
  if (new Set(keys.map((key) => key.id)).size !== keys.length) throw new Error('SESSION_KEYS must not repeat a key id')
  const [first, ...others] = keys
  if (!first) throw new Error('SESSION_KEYS must hold at least one key')
  return [first, ...others]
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
