import type { SignedTokens } from '../tokens/signed-tokens.ts'

export interface SessionClaims {
  sessionId: string
  accountId: string
}

const purpose = 'session'

export class SessionTokens {
  constructor(private readonly tokens: SignedTokens) {}

  sign(claims: SessionClaims): string {
    return this.tokens.sign(purpose, { sessionId: claims.sessionId, accountId: claims.accountId })
  }

  verify(token: string): SessionClaims | undefined {
    const value = this.tokens.verify(purpose, token)
    if (!value || !('sessionId' in value) || typeof value.sessionId !== 'string') return undefined
    if (!('accountId' in value) || typeof value.accountId !== 'string') return undefined
    return { sessionId: value.sessionId, accountId: value.accountId }
  }
}
