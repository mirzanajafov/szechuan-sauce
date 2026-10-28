import { Controller, NotFoundException, Param, ParseUUIDPipe, Post, Res } from '@nestjs/common'
import type { CancelAnswer, PayAnswer } from '@szechuan/contracts'
import type { FastifyReply } from 'fastify'
import { IdempotencyKeyPipe } from '../idempotency-key.pipe.ts'
import { RequestHeader } from '../request-header.ts'
import { SessionPipe } from '../sessions/session.pipe.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { CheckoutService } from './checkout.service.ts'

const payStatus: Record<PayAnswer['outcome'], number> = { confirmed: 200, payment_failed: 402, in_progress: 409, too_late: 410, busy: 503 }

const cancelStatus: Record<CancelAnswer['outcome'], number> = { cancelled: 200, already_ended: 409, busy: 503 }

@Controller('reservations')
export class ReservationsController {
  constructor(private readonly checkout: CheckoutService) {}

  @Post(':id/pay')
  async pay(
    @Param('id', ParseUUIDPipe) id: string,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @RequestHeader('idempotency-key', IdempotencyKeyPipe) idempotencyKey: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<PayAnswer> {
    const answer = await this.checkout.pay(id, session.accountId, idempotencyKey)
    if (!answer) throw new NotFoundException(`reservation ${id} does not exist`)
    reply.status(payStatus[answer.outcome])
    return answer
  }

  @Post(':id/cancel')
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CancelAnswer> {
    const answer = await this.checkout.cancel(id, session.accountId)
    if (!answer) throw new NotFoundException(`reservation ${id} does not exist`)
    reply.status(cancelStatus[answer.outcome])
    return answer
  }
}
