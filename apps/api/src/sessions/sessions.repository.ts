import { randomUUID } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import { Database } from '../database/database.ts'
import type { SessionClaims } from './session-tokens.ts'

@Injectable()
export class SessionsRepository {
  constructor(private readonly db: Database) {}

  async createAnonymous(): Promise<SessionClaims> {
    const claims = { sessionId: randomUUID(), accountId: randomUUID() }
    await this.db.pool.query('WITH account AS (INSERT INTO accounts (id) VALUES ($1)) INSERT INTO sessions (id, account_id) VALUES ($2, $1)', [
      claims.accountId,
      claims.sessionId,
    ])
    return claims
  }

  async isActive(sessionId: string): Promise<boolean> {
    const { rows } = await this.db.pool.query<{ active: boolean }>('SELECT EXISTS (SELECT 1 FROM sessions WHERE id = $1 AND revoked_at IS NULL) AS active', [
      sessionId,
    ])
    return rows[0]?.active === true
  }
}
