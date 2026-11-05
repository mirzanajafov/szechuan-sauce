import { Controller, Get, NotFoundException, Param, Res } from '@nestjs/common'
import type { PurchaseAnswer } from '@szechuan/contracts'
import type { FastifyReply } from 'fastify'
import { RequestHeader } from '../request-header.ts'
import { SessionPipe } from '../sessions/session.pipe.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { statusOf } from './purchases.controller.ts'
import { PurchasesService } from './purchases.service.ts'
import { RequestIdPipe } from './request-id.pipe.ts'

@Controller('purchase-requests')
export class PurchaseRequestsController {
  constructor(private readonly purchases: PurchasesService) {}

  @Get(':id')
  async poll(
    @Param('id', RequestIdPipe) requestId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<PurchaseAnswer> {
    const answer = await this.purchases.poll(requestId, session.accountId)
    if (!answer) throw new NotFoundException(`purchase request ${String(requestId)} does not exist`)
    reply.status(statusOf[answer.outcome])
    return answer
  }
}
