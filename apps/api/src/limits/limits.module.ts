import { type DynamicModule, Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common'
import type { Redis } from 'ioredis'
import { closeRedis, redisClient } from '../redis/redis.module.ts'
import { LIMITS_ON, LIMITS_REDIS, RateLimits } from './rate-limits.ts'

const limitsCommandTimeoutMs = 250

@Global()
@Module({})
export class LimitsModule implements OnApplicationShutdown {
  constructor(@Inject(LIMITS_REDIS) private readonly redis: Redis) {}

  static register(on: boolean, redisUrl: string): DynamicModule {
    return {
      module: LimitsModule,
      providers: [
        RateLimits,
        { provide: LIMITS_ON, useValue: on },
        {
          provide: LIMITS_REDIS,
          useFactory: () => redisClient(redisUrl, LimitsModule.name, { lazyConnect: false, enableOfflineQueue: false, commandTimeout: limitsCommandTimeoutMs }),
        },
      ],
      exports: [RateLimits],
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await closeRedis(this.redis)
  }
}
