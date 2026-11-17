import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, Post, Res, UnauthorizedException } from '@nestjs/common'
import type { IssuedChallenge, JoinAnswer, StatusAnswer } from '@szechuan/contracts'
import type { FastifyReply } from 'fastify'
import { DropConfigs } from '../drops/drop-configs.ts'
import { PositiveIdPipe } from '../positive-id.pipe.ts'
import { RequestHeader } from '../request-header.ts'
import { SessionPipe } from '../sessions/session.pipe.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { SessionsRepository } from '../sessions/sessions.repository.ts'
import { ProofOfWork } from './proof-of-work.ts'
import { hasRoom, RoomLine, type RoomDrop } from './room-line.ts'

const joinStatuses: Record<JoinAnswer['outcome'], number> = { joined: 201, refused: 403, ended: 409 }
const statusStatuses: Record<StatusAnswer['outcome'], number> = {
  admitted: 200,
  lapsed: 409,
  sold_out: 409,
  waiting: 200,
  too_early: 429,
  refused: 403,
  ended: 409,
}

function joinBodyOf(body: unknown): { challenge: string; solution: unknown } {
  if (typeof body !== 'object' || body === null || !('challenge' in body) || typeof body.challenge !== 'string' || !('solution' in body))
    throw new BadRequestException('a join needs a challenge and its solution')
  return { challenge: body.challenge, solution: body.solution }
}

@Controller('drops')
export class RoomController {
  constructor(
    private readonly drops: DropConfigs,
    private readonly sessions: SessionsRepository,
    private readonly proofOfWork: ProofOfWork,
    private readonly line: RoomLine,
  ) {}

  @Post(':id/room/challenge')
  async challenge(
    @Param('id', new PositiveIdPipe('a drop id')) dropId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
  ): Promise<IssuedChallenge> {
    const drop = await this.roomDrop(dropId)
    if (Date.now() >= drop.endsAt.getTime()) throw new ConflictException(`drop ${String(dropId)} has ended, so it admits nobody`)
    await this.requireActive(session)
    return this.proofOfWork.issue(drop.id, session)
  }

  @Post(':id/room/join')
  async join(
    @Param('id', new PositiveIdPipe('a drop id')) dropId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<JoinAnswer> {
    const drop = await this.roomDrop(dropId)
    const { challenge, solution } = joinBodyOf(body)
    await this.requireActive(session)
    const answer = await this.line.join(drop, session, challenge, solution)
    reply.status(joinStatuses[answer.outcome])
    return answer
  }

  @Get(':id/room/status')
  async status(
    @Param('id', new PositiveIdPipe('a drop id')) dropId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
    @RequestHeader('ticket') ticket: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StatusAnswer> {
    const answer = await this.line.status(await this.roomDrop(dropId), session, typeof ticket === 'string' ? ticket : '')
    if (answer.outcome === 'admitted') await this.requireActive(session)
    reply.status(statusStatuses[answer.outcome])
    if (answer.outcome === 'too_early') reply.header('retry-after', String(Math.ceil(answer.retryAfterMs / 1000)))
    return answer
  }

  private async roomDrop(dropId: number): Promise<RoomDrop> {
    const drop = await this.drops.find(dropId)
    if (!drop) throw new NotFoundException(`drop ${String(dropId)} does not exist`)
    if (!hasRoom(drop)) throw new ConflictException(`drop ${String(dropId)} has no waiting room`)
    return drop
  }

  private async requireActive(session: SessionClaims): Promise<void> {
    if (!(await this.sessions.isActive(session.sessionId))) throw new UnauthorizedException('the session was revoked')
  }
}
