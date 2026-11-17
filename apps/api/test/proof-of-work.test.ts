import { createHash } from 'node:crypto'
import { solve, startsWithZeroBits, verify } from '@szechuan/pow'
import { describe, expect, it } from 'vitest'
import { ProofOfWork, sessionHashOf, solves } from '../src/room/proof-of-work.ts'
import { SessionTokens } from '../src/sessions/session-tokens.ts'
import { SignedTokens } from '../src/tokens/signed-tokens.ts'
import { sessionKeys } from './support/builders.ts'

const session = { sessionId: 'session-1', accountId: 'account-1' }
const now = Date.parse('2026-11-17T08:00:00.000Z')
const proofOfWork = new ProofOfWork(new SignedTokens(sessionKeys), 6)

function nodeHash(challenge: string, puzzle: number, counter: number): Buffer {
  const input = Buffer.alloc(37)
  createHash('sha256').update(challenge).digest().copy(input)
  input.writeUInt8(puzzle, 32)
  input.writeUInt32BE(counter, 33)
  return createHash('sha256').update(input).digest()
}

function solvedChallenge(drop = 7) {
  const { challenge } = proofOfWork.issue(drop, session, now)
  return { challenge, solution: solve(challenge, 6).solution }
}

describe('a challenge', () => {
  it('names the drop, a hash of the session, its difficulty and its expiry five minutes on, and never two alike', () => {
    const issued = proofOfWork.issue(7, session, now)
    const claims = new SignedTokens(sessionKeys).verify('challenge', issued.challenge)

    expect(issued).toMatchObject({ difficulty: 6, expiresAt: '2026-11-17T08:05:00.000Z' })
    expect(claims).toMatchObject({ purpose: 'challenge', drop: 7, sessionHash: sessionHashOf('session-1'), difficulty: 6, exp: now + 300_000 })
    expect(proofOfWork.issue(7, session, now).challenge).not.toBe(issued.challenge)
  })

  it('is passed by a solution the shared solver found, for its session and drop, until it expires', () => {
    const { challenge, solution } = solvedChallenge()

    expect(proofOfWork.refusal(challenge, solution, session, 7, now + 299_999)).toBeNull()
    expect(proofOfWork.refusal(challenge, solution, session, 7, now + 300_000)).toBe('expired')
  })

  it('refuses another session, another drop and a solution that solves nothing', () => {
    const { challenge, solution } = solvedChallenge()
    const [first = 0, ...rest] = solution
    const failing =
      Array.from({ length: 300 }, (_, offset) => first + offset + 1).find((counter) => !startsWithZeroBits(nodeHash(challenge, 0, counter), 6)) ?? -1

    expect(proofOfWork.refusal(challenge, solution, { ...session, sessionId: 'session-2' }, 7, now)).toBe('for another session')
    expect(proofOfWork.refusal(challenge, solution, session, 8, now)).toBe('for another drop')
    expect(proofOfWork.refusal(challenge, [failing, ...rest], session, 7, now)).toBe('not solved')
    expect(proofOfWork.refusal(challenge, new Array(8), session, 7, now)).toBe('not solved')
    expect(proofOfWork.refusal(challenge, solution.slice(1), session, 7, now)).toBe('not solved')
    expect(proofOfWork.refusal(challenge, 'not a list', session, 7, now)).toBe('not solved')
  })

  it("refuses a token that isn't a challenge it signed, a session token among them", () => {
    const { challenge, solution } = solvedChallenge()
    const [keyId, payload] = challenge.split('.')

    expect(proofOfWork.refusal(new SessionTokens(new SignedTokens(sessionKeys)).sign(session), solution, session, 7, now)).toBe('not a challenge')
    expect(proofOfWork.refusal(`${String(keyId)}.${String(payload)}.forged`, solution, session, 7, now)).toBe('not a challenge')
    expect(new SessionTokens(new SignedTokens(sessionKeys)).verify(challenge)).toBeUndefined()
  })
})

describe("the API's check of a solution", () => {
  it('agrees with the shared verifier on solutions and on corrupted ones, since the two hash the same bytes', () => {
    for (let drop = 1; drop <= 20; drop += 1) {
      const { challenge, solution } = solvedChallenge(drop)
      const corrupted = solution.map((counter, puzzle) => (puzzle === drop % 8 ? counter + 1 : counter))
      expect(solves(challenge, 6, solution)).toBe(true)
      expect(solves(challenge, 6, corrupted)).toBe(verify(challenge, 6, corrupted))
      expect(solves(challenge, 9, solution)).toBe(verify(challenge, 9, solution))
    }
  })

  it('refuses an array with holes, which `every` alone would skip', () => {
    const { challenge } = solvedChallenge()
    expect(solves(challenge, 0, new Array(8))).toBe(false)
    expect(verify(challenge, 0, new Array(8))).toBe(false)
  })
})
