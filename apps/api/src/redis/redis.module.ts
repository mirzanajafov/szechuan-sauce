import { type DynamicModule, Global, Logger, Module, type OnApplicationShutdown } from '@nestjs/common'
import { Redis, type RedisOptions } from 'ioredis'

const commandTimeoutMs = 2000
const unavailableMessages = new Set(['Command timed out', 'Connection is closed.', "Stream isn't writeable and enableOfflineQueue options is false"])
const unavailableReplies = /^(LOADING|READONLY|OOM|BUSY|MASTERDOWN|TRYAGAIN) /

export function isRedisDown(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    error.name === 'MaxRetriesPerRequestError' ||
    unavailableMessages.has(error.message) ||
    (error.name === 'ReplyError' && unavailableReplies.test(error.message))
  )
}

export function redisClient(url: string, context: string, tuning: Pick<RedisOptions, 'lazyConnect' | 'enableOfflineQueue' | 'commandTimeout'> = {}): Redis {
  const logger = new Logger(context)
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, commandTimeout: commandTimeoutMs, ...tuning })
  redis.on('error', (error: Error) => {
    logger.error(`the Redis connection failed: ${error.message}`)
  })
  return redis
}

export async function closeRedis(redis: Redis): Promise<void> {
  await redis.quit().catch(() => {
    redis.disconnect()
  })
}

@Global()
@Module({})
export class RedisModule implements OnApplicationShutdown {
  constructor(private readonly redis: Redis) {}

  static register(url: string): DynamicModule {
    return {
      module: RedisModule,
      providers: [{ provide: Redis, useFactory: () => redisClient(url, RedisModule.name) }],
      exports: [Redis],
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await closeRedis(this.redis)
  }
}
