import { createHash, createHmac } from 'node:crypto'
import type { Client } from './records.ts'

export const humans = 200_000
const humansPerAddress = 2

function mixed(value: number): number {
  const once = Math.imul(value ^ (value >>> 16), 0x7feb352d)
  const twice = Math.imul(once ^ (once >>> 15), 0x846ca68b)
  return (twice ^ (twice >>> 16)) >>> 0
}

export function humanAddress(buyer: number, crowd: number): string {
  const slot = mixed(buyer) % Math.max(1, Math.ceil(crowd / humansPerAddress))
  return `198.${String(18 + (slot >> 16))}.${String((slot >> 8) & 255)}.${String(slot & 255)}`
}

export function humanClient(buyer: number, crowd: number): Client {
  return { actor: 'human', address: humanAddress(buyer, crowd) }
}

export const bots = 10_000

export interface LabBuyer {
  accountId: string
  sessionId: string
}

export function labBuyer(index: number): LabBuyer {
  return { accountId: seededUuid(`account:${String(index)}`), sessionId: seededUuid(`session:${String(index)}`) }
}

export function seededUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function purposeSigner(sessionKey: string, purpose: 'session' | 'challenge'): (claims: object) => string {
  const [id, secret, ...rest] = sessionKey.split(':')
  if (!id || !secret || rest.length > 0) throw new Error('the lab signs with one session key, written id:secret')
  const key = createHmac('sha256', Buffer.from(secret, 'base64')).update(`szechuan token ${purpose}`).digest()
  return (claims) => {
    const signed = `${id}.${Buffer.from(JSON.stringify({ purpose, ...claims })).toString('base64url')}`
    return `${signed}.${createHmac('sha256', key).update(signed).digest('base64url')}`
  }
}

export function labTokens(sessionKey: string): (buyer: LabBuyer) => string {
  const sign = purposeSigner(sessionKey, 'session')
  return ({ sessionId, accountId }) => sign({ sessionId, accountId })
}

export function claimsOf(token: string): unknown {
  const [, payload] = token.split('.')
  if (payload === undefined) return undefined
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
}
