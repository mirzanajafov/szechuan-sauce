import { Injectable, type PipeTransform, UnauthorizedException } from '@nestjs/common'
import { type SessionClaims, SessionTokens } from './session-tokens.ts'

const bearer = /^Bearer (.+)$/i

@Injectable()
export class SessionPipe implements PipeTransform<unknown, SessionClaims> {
  constructor(private readonly tokens: SessionTokens) {}

  transform(authorization: unknown): SessionClaims {
    const token = typeof authorization === 'string' ? bearer.exec(authorization)?.[1] : undefined
    const claims = token === undefined ? undefined : this.tokens.verify(token)
    if (!claims) throw new UnauthorizedException('a valid session token is required')
    return claims
  }
}
