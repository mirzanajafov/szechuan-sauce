import { type DynamicModule, Global, Module } from '@nestjs/common'
import { LIMITS_ON, RateLimits } from './rate-limits.ts'

@Global()
@Module({})
export class LimitsModule {
  static register(on: boolean): DynamicModule {
    return {
      module: LimitsModule,
      providers: [RateLimits, { provide: LIMITS_ON, useValue: on }],
      exports: [RateLimits],
    }
  }
}
