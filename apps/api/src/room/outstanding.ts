import { Injectable, Logger } from '@nestjs/common'
import { Redis } from 'ioredis'
import { messageOf } from '../periodic.ts'
import { roomKeys } from './line-scripts.ts'

@Injectable()
export class Outstanding {
  private readonly logger = new Logger(Outstanding.name)
  private lastFailure: string | undefined

  constructor(private readonly redis: Redis) {}

  leave(dropId: number, accountIds: readonly string[]): void {
    if (accountIds.length === 0) return
    this.letPass(
      `taking ${String(accountIds.length)} buyers of drop ${String(dropId)} out of the room`,
      this.redis.zrem(roomKeys(dropId).outstanding, ...accountIds),
    )
  }

  keepUntilDecided(drop: { id: number; endsAt: Date }, accountId: string): void {
    this.letPass(
      `keeping a queued buyer of drop ${String(drop.id)} in the room`,
      this.redis.zadd(roomKeys(drop.id).outstanding, 'XX', String(drop.endsAt.getTime()), accountId),
    )
  }

  private letPass(task: string, command: Promise<unknown>): void {
    void command.then(
      () => {
        this.lastFailure = undefined
      },
      (error: unknown) => {
        const failure = messageOf(error)
        if (failure !== this.lastFailure) this.logger.warn(`${task} failed, and the entry lapses on its own: ${failure}`)
        this.lastFailure = failure
      },
    )
  }
}
