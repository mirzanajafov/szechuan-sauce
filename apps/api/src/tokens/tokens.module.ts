import { type DynamicModule, Module } from '@nestjs/common'
import type { SessionKeys } from '../config.ts'
import { SignedTokens } from './signed-tokens.ts'

@Module({})
export class TokensModule {
  static register(keys: SessionKeys): DynamicModule {
    return {
      module: TokensModule,
      global: true,
      providers: [{ provide: SignedTokens, useValue: new SignedTokens(keys) }],
      exports: [SignedTokens],
    }
  }
}
