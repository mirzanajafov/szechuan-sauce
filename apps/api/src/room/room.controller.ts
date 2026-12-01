import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, Post, Res } from '@nestjs/common'
import type { IssuedChallenge, JoinAnswer, RateLimited, StatusAnswer } from '@szechuan/contracts'
import type { FastifyReply } from 'fastify'
import { retryAfterOf } from '../busy.ts'
import { ClientAddress } from '../client-address.ts'
import { RateLimits } from '../limits/rate-limits.ts'
import { DropConfigs } from '../drops/drop-configs.ts'
import { PositiveIdPipe } from '../positive-id.pipe.ts'
import { joinStatusOf, roomStatusOf } from '../purchases/answer-statuses.ts'
import { ReceivedAt } from '../received-at.ts'
import { RequestHeader } from '../request-header.ts'
import { SessionPipe } from '../sessions/session.pipe.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { ProofOfWork } from './proof-of-work.ts'
import { hasRoom, RoomLine, type RoomDrop } from './room-line.ts'

function joinBodyOf(body: unknown): { challenge: string; solution: unknown } {
  if (typeof body !== 'object' || body === null || !('challenge' in body) || typeof body.challenge !== 'string' || !('solution' in body))
    throw new BadRequestException('a join needs a challenge and its solution')
  return { challenge: body.challenge, solution: body.solution }
}

@Controller('drops')
export class RoomController {
  constructor(
    private readonly drops: DropConfigs,
    private readonly proofOfWork: ProofOfWork,
    private readonly line: RoomLine,
    private readonly limits: RateLimits,
  ) {}

  @Post(':id/room/challenge')
  async challenge(
    @Param('id', new PositiveIdPipe('a drop id')) dropId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @ClientAddress() address: string,
    @ReceivedAt() receivedAt: number,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<IssuedChallenge | RateLimited> {
    const drop = await this.roomDrop(dropId)
    const now = Date.now()
    if (now >= drop.endsAt.getTime()) throw new ConflictException(`drop ${String(dropId)} has ended, so it admits nobody`)
    if (receivedAt < drop.opensAt.getTime()) throw new ConflictException(`the room of drop ${String(dropId)} opens at ${drop.opensAt.toISOString()}`)
    const limited = await this.limits.challenge(session.accountId, address)
    if (limited) {
      reply.status(429).header('retry-after', retryAfterOf(limited.retryAfterMs))
      return limited
    }
    await this.line.requireActive(session)
    return this.proofOfWork.issue(drop, session, now)
  }

  @Post(':id/room/join')
  async join(
    @Param('id', new PositiveIdPipe('a drop id')) dropId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @ClientAddress() address: string,
    @ReceivedAt() receivedAt: number,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<JoinAnswer> {
    const drop = await this.roomDrop(dropId)
    const { challenge, solution } = joinBodyOf(body)
    const answer = await this.line.join(drop, session, address, challenge, solution, receivedAt)
    reply.status(joinStatusOf[answer.outcome])
    if (answer.outcome === 'rate_limited') reply.header('retry-after', retryAfterOf(answer.retryAfterMs))
    return answer
  }

  @Get(':id/room/status')
  async status(
    @Param('id', new PositiveIdPipe('a drop id')) dropId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @RequestHeader('ticket') ticket: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StatusAnswer> {
    if (typeof ticket !== 'string') throw new BadRequestException('a status needs the ticket in the Ticket header')
    const answer = await this.line.status(await this.roomDrop(dropId), session, ticket)
    reply.status(roomStatusOf[answer.outcome])
    if (answer.outcome === 'too_early') reply.header('retry-after', retryAfterOf(answer.retryAfterMs))
    return answer
  }

  private async roomDrop(dropId: number): Promise<RoomDrop> {
    const drop = await this.drops.find(dropId)
    if (!drop) throw new NotFoundException(`drop ${String(dropId)} does not exist`)
    if (!hasRoom(drop)) throw new ConflictException(`drop ${String(dropId)} has no waiting room`)
    return drop
  }
}
