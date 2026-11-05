import { Controller, NotFoundException, Param, Post, Res } from '@nestjs/common'
import type { PurchaseAnswer } from '@szechuan/contracts'
import type { FastifyReply } from 'fastify'
import { retryAfter } from '../busy.ts'
import { DropIdPipe } from '../drops/drop-id.pipe.ts'
import { IdempotencyKeyPipe } from '../idempotency-key.pipe.ts'
import { RequestHeader } from '../request-header.ts'
import { SessionPipe } from '../sessions/session.pipe.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { PurchasesService } from './purchases.service.ts'

export const statusOf: Record<PurchaseAnswer['outcome'], number> = {
  held: 201,
  replay: 200,
  already_reserved: 409,
  sold_out: 409,
  ended: 409,
  not_started: 409,
  queued: 202,
  not_admitted: 403,
  rate_limited: 429,
  busy: 503,
}

@Controller('drops')
export class PurchasesController {
  constructor(private readonly purchases: PurchasesService) {}

  @Post(':id/purchase')
  async purchase(
    @Param('id', DropIdPipe) dropId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @RequestHeader('idempotency-key', IdempotencyKeyPipe) idempotencyKey: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<PurchaseAnswer> {
    const answer = await this.purchases.purchase({ dropId, accountId: session.accountId, idempotencyKey })
    if (!answer) throw new NotFoundException(`drop ${String(dropId)} does not exist`)
    reply.status(statusOf[answer.outcome])
    if (answer.outcome === 'busy') reply.header('retry-after', retryAfter)
    return answer
  }
}
