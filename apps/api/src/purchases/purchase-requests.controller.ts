import { Controller, Get, NotFoundException, Param, Res } from '@nestjs/common'
import type { PollAnswer } from '@szechuan/contracts'
import type { FastifyReply } from 'fastify'
import { PositiveIdPipe } from '../positive-id.pipe.ts'
import { RequestHeader } from '../request-header.ts'
import { SessionPipe } from '../sessions/session.pipe.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { pollStatusOf } from './answer-statuses.ts'
import { PurchasesService } from './purchases.service.ts'

@Controller('purchase-requests')
export class PurchaseRequestsController {
  constructor(private readonly purchases: PurchasesService) {}

  @Get(':id')
  async poll(
    @Param('id', new PositiveIdPipe('a purchase request id')) requestId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<PollAnswer> {
    const answer = await this.purchases.poll(requestId, session.accountId)
    if (!answer) throw new NotFoundException(`purchase request ${String(requestId)} does not exist`)
    reply.status(pollStatusOf[answer.outcome])
    return answer
  }
}
