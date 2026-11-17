import { Global, Module } from '@nestjs/common'
import { SignedTokens } from '../tokens/signed-tokens.ts'
import { SessionTokens } from './session-tokens.ts'
import { SessionsController } from './sessions.controller.ts'
import { SessionsRepository } from './sessions.repository.ts'

@Global()
@Module({
  controllers: [SessionsController],
  providers: [SessionsRepository, { provide: SessionTokens, useFactory: (tokens: SignedTokens) => new SessionTokens(tokens), inject: [SignedTokens] }],
  exports: [SessionTokens, SessionsRepository],
})
export class SessionsModule {}
