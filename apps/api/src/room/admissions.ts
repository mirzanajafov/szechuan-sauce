import { Injectable } from '@nestjs/common'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { SignedTokens } from '../tokens/signed-tokens.ts'

const purpose = 'admission'

@Injectable()
export class Admissions {
  constructor(private readonly tokens: SignedTokens) {}

  sign(drop: number, session: SessionClaims, exp: number): string {
    return this.tokens.sign(purpose, { drop, account: session.accountId, session: session.sessionId, exp })
  }

  admits(admission: string, drop: number, session: SessionClaims, now: number): boolean {
    const claims = this.tokens.verify(purpose, admission)
    if (!claims || !('drop' in claims) || !('account' in claims) || !('session' in claims) || !('exp' in claims)) return false
    return claims.drop === drop && this.heldBy(claims, session) && typeof claims.exp === 'number' && now < claims.exp
  }

  protected heldBy(claims: { account: unknown; session: unknown }, session: SessionClaims): boolean {
    return claims.account === session.accountId && claims.session === session.sessionId
  }
}
