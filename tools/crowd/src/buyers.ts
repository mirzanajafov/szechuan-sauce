import { randomBytes } from 'node:crypto'
import type { IssuedChallenge } from '@szechuan/contracts'
import { labPowDifficulty, purposeSigner, seededUuid } from '@szechuan/loadgen'
import type pg from 'pg'

export interface CrowdBuyer {
  accountId: string
  sessionId: string
}

const seedBatch = 5000
const challengeLifetimeMs = 5 * 60 * 1000

export function crowdBuyer(index: number): CrowdBuyer {
  return { accountId: seededUuid(`crowd account:${String(index)}`), sessionId: seededUuid(`crowd session:${String(index)}`) }
}

export async function seedBuyers(pool: pg.Pool, count: number): Promise<void> {
  for (let first = 0; first < count; first += seedBatch) {
    const buyers = Array.from({ length: Math.min(seedBatch, count - first) }, (_, offset) => crowdBuyer(first + offset))
    const accountIds = buyers.map((buyer) => buyer.accountId)
    await pool.query('INSERT INTO accounts (id) SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING', [accountIds])
    await pool.query('INSERT INTO sessions (id, account_id) SELECT * FROM unnest($1::uuid[], $2::uuid[]) ON CONFLICT DO NOTHING', [
      buyers.map((buyer) => buyer.sessionId),
      accountIds,
    ])
  }
}

export function sessionSigner(sessionKey: string): (buyer: CrowdBuyer) => string {
  const sign = purposeSigner(sessionKey, 'session')
  return ({ sessionId, accountId }) => sign({ sessionId, accountId })
}

export function challengeMinter(
  sessionKey: string,
  now: () => number = Date.now,
): (drop: { id: number; endsAt: number }, buyer: CrowdBuyer) => IssuedChallenge {
  const sign = purposeSigner(sessionKey, 'challenge')
  return (drop, buyer) => {
    const exp = Math.min(now() + challengeLifetimeMs, drop.endsAt)
    const nonce = randomBytes(16).toString('base64url')
    return {
      challenge: sign({ drop: drop.id, session: buyer.sessionId, nonce, difficulty: labPowDifficulty, exp }),
      difficulty: labPowDifficulty,
      expiresAt: new Date(exp).toISOString(),
    }
  }
}
