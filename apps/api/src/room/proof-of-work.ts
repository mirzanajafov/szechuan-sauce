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
  session: string
  difficulty: number
  exp: number
}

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
  if (!value || !('drop' in value) || !('session' in value) || !('difficulty' in value) || !('exp' in value)) return undefined
  const { drop, session, difficulty, exp } = value
  if (typeof drop !== 'number' || typeof session !== 'string' || typeof difficulty !== 'number' || typeof exp !== 'number') return undefined
  return { drop, session, difficulty, exp }
}

export class ProofOfWork {
  constructor(
    private readonly tokens: SignedTokens,
    private readonly difficulty: number,
  ) {}

  issue(drop: { id: number; endsAt: Date }, session: SessionClaims, now = Date.now()): IssuedChallenge {
    const exp = Math.min(now + challengeLifetimeMs, drop.endsAt.getTime())
    const nonce = randomBytes(16).toString('base64url')
    const challenge = this.tokens.sign(purpose, { drop: drop.id, session: session.sessionId, nonce, difficulty: this.difficulty, exp })
    return { challenge, difficulty: this.difficulty, expiresAt: new Date(exp).toISOString() }
  }

  refusal(challenge: string, solution: unknown, session: SessionClaims, drop: number, now = Date.now()): Refusal | null {
    const claims = claimsOf(this.tokens.verify(purpose, challenge))
    if (!claims) return 'not a challenge'
    if (claims.session !== session.sessionId) return 'for another session'
    if (claims.drop !== drop) return 'for another drop'
    if (now >= claims.exp) return 'expired'
    return solves(challenge, claims.difficulty, solution) ? null : 'not solved'
  }
}
