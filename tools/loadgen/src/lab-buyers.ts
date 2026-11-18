import { createHash, createHmac } from 'node:crypto'
import type { Client } from './records.ts'

export const humans = 200_000
const humanAddresses = 40_000

export function humanClient(buyer: number): Client {
  const slot = (Math.imul(buyer, 0x9e3779b1) >>> 0) % humanAddresses
  return { actor: 'human', address: `198.18.${String(slot >> 8)}.${String(slot & 255)}` }
}

export const bots = 10_000

export interface LabBuyer {
  accountId: string
  sessionId: string
}

export function labBuyer(index: number): LabBuyer {
  return { accountId: uuidFrom(`account:${String(index)}`), sessionId: uuidFrom(`session:${String(index)}`) }
}

function uuidFrom(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function labTokens(sessionKey: string): (buyer: LabBuyer) => string {
  const [id, secret, ...rest] = sessionKey.split(':')
  if (!id || !secret || rest.length > 0) throw new Error('the lab signs with one session key, written id:secret')
  const key = createHmac('sha256', Buffer.from(secret, 'base64')).update('szechuan token session').digest()
  return ({ sessionId, accountId }) => {
    const signed = `${id}.${Buffer.from(JSON.stringify({ purpose: 'session', sessionId, accountId })).toString('base64url')}`
    return `${signed}.${createHmac('sha256', key).update(signed).digest('base64url')}`
  }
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
