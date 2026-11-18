import { Controller, Post, Res } from '@nestjs/common'
import type { RateLimited } from '@szechuan/contracts'
import type { FastifyReply } from 'fastify'
import { retryAfterOf } from '../busy.ts'
import { ClientAddress } from '../client-address.ts'
import { RateLimits } from '../limits/rate-limits.ts'
import { SessionTokens } from './session-tokens.ts'
import { SessionsRepository } from './sessions.repository.ts'

export interface CreatedSession {
  accountId: string
  token: string
}

@Controller('sessions')
export class SessionsController {
  constructor(
    private readonly sessions: SessionsRepository,
    private readonly tokens: SessionTokens,
    private readonly limits: RateLimits,
  ) {}

  @Post()
  async create(@ClientAddress() address: string, @Res({ passthrough: true }) reply: FastifyReply): Promise<CreatedSession | RateLimited> {
    const limited = await this.limits.newAccount(address)
    if (limited) {
      reply.status(429).header('retry-after', retryAfterOf(limited.retryAfterMs))
      return limited
    }
    const claims = await this.sessions.createAnonymous()
    return { accountId: claims.accountId, token: this.tokens.sign(claims) }
  }
}
