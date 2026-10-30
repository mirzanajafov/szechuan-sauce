import { createHmac } from 'node:crypto'
import { labBuyer, labTokens } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import type { SessionKey } from '../src/config.ts'
import { SessionTokens } from '../src/sessions/session-tokens.ts'

const current: SessionKey = { id: 'k2', secret: Buffer.alloc(32, 2) }
const previous: SessionKey = { id: 'k1', secret: Buffer.alloc(32, 1) }
const claims = { sessionId: 'session-1', accountId: 'account-1' }

function forge(key: SessionKey, payload: object): string {
  const signed = `${key.id}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
  return `${signed}.${createHmac('sha256', key.secret).update(signed).digest('base64url')}`
}

describe('session tokens', () => {
  const tokens = new SessionTokens([current, previous])

  it('verifies a token it signed', () => {
    expect(tokens.verify(tokens.sign(claims))).toEqual(claims)
  })

  it('still verifies a token signed with an older key that is kept for rotation', () => {
    expect(tokens.verify(new SessionTokens([previous]).sign(claims))).toEqual(claims)
  })

  it('rejects a token signed with a key it does not have', () => {
    expect(new SessionTokens([current]).verify(new SessionTokens([previous]).sign(claims))).toBeUndefined()
  })

  it('rejects a token whose payload was changed', () => {
    const [keyId, , signature] = tokens.sign(claims).split('.')
    const swapped = Buffer.from(JSON.stringify({ purpose: 'session', ...claims, accountId: 'account-2' })).toString('base64url')

    expect(tokens.verify(`${String(keyId)}.${swapped}.${String(signature)}`)).toBeUndefined()
  })

  it('rejects a correctly signed token with another purpose', () => {
    expect(tokens.verify(forge(current, { purpose: 'admission', ...claims }))).toBeUndefined()
  })

  it('verifies the tokens the load generator signs for the lab buyers', () => {
    const buyer = labBuyer(7)

    expect(tokens.verify(labTokens(`k2:${current.secret.toString('base64')}`)(buyer))).toEqual(buyer)
  })

  it.each(['', 'a.b', 'a.b.c.d', 'k2..'])('rejects the malformed token "%s"', (token) => {
    expect(tokens.verify(token)).toBeUndefined()
  })
})
