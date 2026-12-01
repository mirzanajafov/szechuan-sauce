import { createParamDecorator, type ExecutionContext } from '@nestjs/common'
import type { FastifyReply } from 'fastify'

export const ReceivedAt = createParamDecorator(
  (_: unknown, context: ExecutionContext): number => Math.round(Date.now() - context.switchToHttp().getResponse<FastifyReply>().elapsedTime),
)
