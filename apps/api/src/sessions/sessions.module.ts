import { type DynamicModule, Module } from '@nestjs/common'
import type { SessionKeys } from '../config.ts'
import { SignedTokens } from '../tokens/signed-tokens.ts'
import { SessionTokens } from './session-tokens.ts'
import { SessionsController } from './sessions.controller.ts'
import { SessionsRepository } from './sessions.repository.ts'

@Module({})
export class SessionsModule {
  static register(keys: SessionKeys): DynamicModule {
    return {
      module: SessionsModule,
      global: true,
      controllers: [SessionsController],
      providers: [
        SessionsRepository,
        { provide: SignedTokens, useValue: new SignedTokens(keys) },
        { provide: SessionTokens, useFactory: (tokens: SignedTokens) => new SessionTokens(tokens), inject: [SignedTokens] },
      ],
      exports: [SessionTokens, SignedTokens],
    }
  }
}
