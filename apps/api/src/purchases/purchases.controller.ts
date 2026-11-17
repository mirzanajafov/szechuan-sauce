import { Controller, NotFoundException, Param, Post, Res } from '@nestjs/common'
import type { PurchaseAnswer } from '@szechuan/contracts'
import type { FastifyReply } from 'fastify'
import { retryAfter } from '../busy.ts'
import { IdempotencyKeyPipe } from '../idempotency-key.pipe.ts'
import { PositiveIdPipe } from '../positive-id.pipe.ts'
import { RequestHeader } from '../request-header.ts'
import { SessionPipe } from '../sessions/session.pipe.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { statusOf } from './answer-statuses.ts'
import { PurchasesService } from './purchases.service.ts'

@Controller('drops')
export class PurchasesController {
  constructor(private readonly purchases: PurchasesService) {}

  @Post(':id/purchase')
  async purchase(
    @Param('id', new PositiveIdPipe('a drop id')) dropId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @RequestHeader('idempotency-key', IdempotencyKeyPipe) idempotencyKey: string,
    @RequestHeader('admission') admission: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<PurchaseAnswer> {
    const answer = await this.purchases.purchase({ dropId, session, idempotencyKey, admission: typeof admission === 'string' ? admission : '' })
    if (!answer) throw new NotFoundException(`drop ${String(dropId)} does not exist`)
    reply.status(statusOf[answer.outcome])
    if (answer.outcome === 'busy') reply.header('retry-after', retryAfter)
    return answer
  }
}
