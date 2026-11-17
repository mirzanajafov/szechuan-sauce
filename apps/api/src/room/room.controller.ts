import { ConflictException, Controller, NotFoundException, Param, Post } from '@nestjs/common'
import type { IssuedChallenge } from '@szechuan/contracts'
import { DropConfigs } from '../drops/drop-configs.ts'
import { PositiveIdPipe } from '../positive-id.pipe.ts'
import { RequestHeader } from '../request-header.ts'
import { SessionPipe } from '../sessions/session.pipe.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { ProofOfWork } from './proof-of-work.ts'

@Controller('drops')
export class RoomController {
  constructor(
    private readonly drops: DropConfigs,
    private readonly proofOfWork: ProofOfWork,
  ) {}

  @Post(':id/room/challenge')
  async challenge(
    @Param('id', new PositiveIdPipe('a drop id')) dropId: number,
    @RequestHeader('authorization', SessionPipe) session: SessionClaims,
  ): Promise<IssuedChallenge> {
    const drop = await this.drops.find(dropId)
    if (!drop) throw new NotFoundException(`drop ${String(dropId)} does not exist`)
    if (!drop.room) throw new ConflictException(`drop ${String(dropId)} has no waiting room, so it needs no proof of work`)
    return this.proofOfWork.issue(dropId, session)
  }
}
