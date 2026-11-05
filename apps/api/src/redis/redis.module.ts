import { type DynamicModule, Global, Logger, Module, type OnApplicationShutdown } from '@nestjs/common'
import { Redis } from 'ioredis'

const commandTimeoutMs = 2000

export function isRedisDown(error: unknown): boolean {
  return error instanceof Error && (error.name === 'MaxRetriesPerRequestError' || error.message === 'Command timed out')
}

function lazyClient(url: string): Redis {
  const logger = new Logger(RedisModule.name)
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, commandTimeout: commandTimeoutMs })
  redis.on('error', (error: Error) => {
    logger.error(`the Redis connection failed: ${error.message}`)
  })
  return redis
}

@Global()
@Module({})
export class RedisModule implements OnApplicationShutdown {
  constructor(private readonly redis: Redis) {}

  static register(url: string): DynamicModule {
    return {
      module: RedisModule,
      providers: [{ provide: Redis, useFactory: () => lazyClient(url) }],
      exports: [Redis],
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.redis.quit().catch(() => {
      this.redis.disconnect()
    })
  }
}
