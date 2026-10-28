import { Controller, Post } from '@nestjs/common'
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
  ) {}

  @Post()
  async create(): Promise<CreatedSession> {
    const claims = await this.sessions.createAnonymous()
    return { accountId: claims.accountId, token: this.tokens.sign(claims) }
  }
}
