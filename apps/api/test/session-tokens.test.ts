import { createHmac } from 'node:crypto'
import { labBuyer, labTokens } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import type { SessionKey } from '../src/config.ts'
import { SignedTokens } from '../src/tokens/signed-tokens.ts'
import { sessionTokens } from './support/builders.ts'

const current: SessionKey = { id: 'k2', secret: Buffer.alloc(32, 2) }
const previous: SessionKey = { id: 'k1', secret: Buffer.alloc(32, 1) }
const claims = { sessionId: 'session-1', accountId: 'account-1' }

function forge(key: SessionKey, purpose: string, payload: object): string {
  const signed = `${key.id}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
  const purposeKey = createHmac('sha256', key.secret).update(`szechuan token ${purpose}`).digest()
  return `${signed}.${createHmac('sha256', purposeKey).update(signed).digest('base64url')}`
}

describe('session tokens', () => {
  const tokens = sessionTokens([current, previous])

  it('verifies a token it signed', () => {
    expect(tokens.verify(tokens.sign(claims))).toEqual(claims)
  })

  it('still verifies a token signed with an older key that is kept for rotation', () => {
    expect(tokens.verify(sessionTokens([previous]).sign(claims))).toEqual(claims)
  })

  it('rejects a token signed with a key it does not have', () => {
    expect(sessionTokens([current]).verify(sessionTokens([previous]).sign(claims))).toBeUndefined()
  })

  it('rejects a token whose payload was changed', () => {
    const [keyId, , signature] = tokens.sign(claims).split('.')
    const swapped = Buffer.from(JSON.stringify({ purpose: 'session', ...claims, accountId: 'account-2' })).toString('base64url')

    expect(tokens.verify(`${String(keyId)}.${swapped}.${String(signature)}`)).toBeUndefined()
  })

  it('keeps the purpose it was asked for when the claims carry one of their own, so no caller can mint another purpose', () => {
    const signed = new SignedTokens([current])
    const token = signed.sign('challenge', { purpose: 'session', ...claims })
    expect(signed.verify('challenge', token)).toMatchObject({ purpose: 'challenge' })
    expect(signed.verify('session', token)).toBeUndefined()
    expect(tokens.verify(token)).toBeUndefined()
  })

  it("rejects a token signed with another purpose's key, and one signed with the session's key that names another purpose", () => {
    expect(tokens.verify(forge(current, 'admission', { purpose: 'admission', ...claims }))).toBeUndefined()
    expect(tokens.verify(forge(current, 'admission', { purpose: 'session', ...claims }))).toBeUndefined()
    expect(tokens.verify(forge(current, 'session', { purpose: 'admission', ...claims }))).toBeUndefined()
    expect(tokens.verify(forge(current, 'session', { purpose: 'session', ...claims }))).toEqual(claims)
  })

  it('verifies the tokens the load generator signs for the lab buyers', () => {
    const buyer = labBuyer(7)

    expect(tokens.verify(labTokens(`k2:${current.secret.toString('base64')}`)(buyer))).toEqual(buyer)
  })

  it.each(['', 'a.b', 'a.b.c.d', 'k2..'])('rejects the malformed token "%s"', (token) => {
    expect(tokens.verify(token)).toBeUndefined()
  })
})
