import { createParamDecorator, type ExecutionContext } from '@nestjs/common'
import type { FastifyRequest } from 'fastify'

export const RequestHeader = createParamDecorator(
  (name: string, context: ExecutionContext): unknown => context.switchToHttp().getRequest<FastifyRequest>().headers[name],
)
