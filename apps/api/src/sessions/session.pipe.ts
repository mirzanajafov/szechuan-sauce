import { Injectable, type PipeTransform, UnauthorizedException } from '@nestjs/common'
import { type SessionClaims, SessionTokens } from './session-tokens.ts'

const scheme = 'Bearer '

@Injectable()
export class SessionPipe implements PipeTransform<unknown, SessionClaims> {
  constructor(private readonly tokens: SessionTokens) {}

  transform(authorization: unknown): SessionClaims {
    const claims = typeof authorization === 'string' && authorization.startsWith(scheme) ? this.tokens.verify(authorization.slice(scheme.length)) : undefined
    if (!claims) throw new UnauthorizedException('a valid session token is required')
    return claims
  }
}
