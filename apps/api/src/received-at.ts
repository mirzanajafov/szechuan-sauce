import { createParamDecorator, type ExecutionContext } from '@nestjs/common'
import type { FastifyInstance, FastifyRequest } from 'fastify'

declare module 'fastify' {
  interface FastifyRequest {
    receivedAt: number
  }
}

export function stampArrivals(fastify: FastifyInstance): void {
  fastify.decorateRequest('receivedAt', 0)
  fastify.addHook('onRequest', (request, _reply, done) => {
    request.receivedAt = Date.now()
    done()
  })
}

export const ReceivedAt = createParamDecorator(
  (_: unknown, context: ExecutionContext): number => context.switchToHttp().getRequest<FastifyRequest>().receivedAt,
)
