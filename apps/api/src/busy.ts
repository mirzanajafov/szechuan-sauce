import { type ArgumentsHost, Catch } from '@nestjs/common'
import { BaseExceptionFilter } from '@nestjs/core'
import type { FastifyReply } from 'fastify'
import { isDatabaseBusy } from './database/database.ts'
import { isRedisDown } from './redis/redis.module.ts'

export const busy = { outcome: 'busy', retryAfterMs: 1000 } as const

export const retryAfterOf = (retryAfterMs: number): string => String(Math.ceil(retryAfterMs / 1000))

export const retryAfter = retryAfterOf(busy.retryAfterMs)

@Catch()
export class BusyFilter extends BaseExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost): void {
    if (!isDatabaseBusy(exception) && !isRedisDown(exception)) {
      super.catch(exception, host)
      return
    }
    void host.switchToHttp().getResponse<FastifyReply>().status(503).header('retry-after', retryAfter).send(busy)
  }
}
