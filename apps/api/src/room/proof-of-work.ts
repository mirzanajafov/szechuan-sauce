import { createHash, randomBytes } from 'node:crypto'
import type { IssuedChallenge } from '@szechuan/contracts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import type { SignedTokens } from '../tokens/signed-tokens.ts'

const purpose = 'challenge'
const subPuzzles = 8
const challengeLifetimeMs = 5 * 60 * 1000

export type Refusal = 'not a challenge' | 'for another session' | 'for another drop' | 'expired' | 'not solved'

interface ChallengeClaims {
  drop: number
  sessionHash: string
  difficulty: number
  exp: number
}

export const sessionHashOf = (sessionId: string): string => createHash('sha256').update(sessionId).digest('base64url')

function startsWithZeroBits(hash: Buffer, bits: number): boolean {
  const wholeBytes = Math.floor(bits / 8)
  if (hash.subarray(0, wholeBytes).some((byte) => byte !== 0)) return false
  const restBits = bits % 8
  return restBits === 0 || (hash[wholeBytes] ?? 0) >> (8 - restBits) === 0
}

export function solves(challenge: string, difficulty: number, solution: unknown): boolean {
  if (!Array.isArray(solution) || solution.length !== subPuzzles) return false
  const input = Buffer.alloc(37)
  createHash('sha256').update(challenge).digest().copy(input)
  return Array.from(solution).every((counter: unknown, puzzle) => {
    if (typeof counter !== 'number' || !Number.isInteger(counter) || counter < 0 || counter >= 2 ** 32) return false
    input.writeUInt8(puzzle, 32)
    input.writeUInt32BE(counter, 33)
    return startsWithZeroBits(createHash('sha256').update(input).digest(), difficulty)
  })
}

function claimsOf(value: object | undefined): ChallengeClaims | undefined {
  if (!value || !('drop' in value) || !('sessionHash' in value) || !('difficulty' in value) || !('exp' in value)) return undefined
  const { drop, sessionHash, difficulty, exp } = value
  if (typeof drop !== 'number' || typeof sessionHash !== 'string' || typeof difficulty !== 'number' || typeof exp !== 'number') return undefined
  return { drop, sessionHash, difficulty, exp }
}

export class ProofOfWork {
  constructor(
    private readonly tokens: SignedTokens,
    private readonly difficulty: number,
  ) {}

  issue(drop: number, session: SessionClaims, now = Date.now()): IssuedChallenge {
    const exp = now + challengeLifetimeMs
    const nonce = randomBytes(16).toString('base64url')
    const challenge = this.tokens.sign(purpose, { drop, sessionHash: sessionHashOf(session.sessionId), nonce, difficulty: this.difficulty, exp })
    return { challenge, difficulty: this.difficulty, expiresAt: new Date(exp).toISOString() }
  }

  refusal(challenge: string, solution: unknown, session: SessionClaims, drop: number, now = Date.now()): Refusal | null {
    const claims = claimsOf(this.tokens.verify(purpose, challenge))
    if (!claims) return 'not a challenge'
    if (claims.sessionHash !== sessionHashOf(session.sessionId)) return 'for another session'
    if (claims.drop !== drop) return 'for another drop'
    if (now >= claims.exp) return 'expired'
    return solves(challenge, claims.difficulty, solution) ? null : 'not solved'
  }
}
