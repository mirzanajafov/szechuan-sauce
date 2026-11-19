import { fields } from '@szechuan/contracts'
import { challengeMinter, crowdBuyer } from '@szechuan/crowd'
import { solve } from '@szechuan/pow'
import { describe, expect, it } from 'vitest'
import { ProofOfWork } from '../src/room/proof-of-work.ts'
import { SignedTokens } from '../src/tokens/signed-tokens.ts'
import { sessionKeys } from './support/builders.ts'

const [signing] = sessionKeys
const sessionKey = `${signing.id}:${signing.secret.toString('base64')}`
const proofOfWork = new ProofOfWork(new SignedTokens(sessionKeys), 18)
const buyer = crowdBuyer(7)
const drop = { id: 42, endsAt: Date.now() + 60_000 }

const refusalOf = (challenge: string, difficulty: number, session = buyer) =>
  proofOfWork.refusal(challenge, solve(challenge, difficulty).solution, { sessionId: session.sessionId, accountId: session.accountId }, drop.id)

describe('a challenge the crowd mints for itself', () => {
  it('passes the join at the difficulty it carries, though the API issues 18 bits to everyone else', () => {
    const { challenge, difficulty } = challengeMinter(sessionKey)(drop, buyer)

    expect(difficulty).toBe(1)
    expect(refusalOf(challenge, difficulty)).toBeNull()
  })

  it('is refused when its difficulty is lowered after signing, when it was signed with another key, or when another session brings it', () => {
    const { challenge } = challengeMinter(sessionKey)(drop, buyer)
    const [keyId, payload, signature] = challenge.split('.')
    const claims = fields(JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')))
    const easier = `${keyId ?? ''}.${Buffer.from(JSON.stringify({ ...claims, difficulty: 0 })).toString('base64url')}.${signature ?? ''}`
    const foreign = challengeMinter(`${signing.id}:${Buffer.alloc(32, 9).toString('base64')}`)(drop, buyer).challenge

    expect(refusalOf(easier, 0)).toBe('not a challenge')
    expect(refusalOf(foreign, 1)).toBe('not a challenge')
    expect(refusalOf(challenge, 1, crowdBuyer(8))).toBe('for another session')
  })
})
