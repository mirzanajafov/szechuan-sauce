import { Injectable, Logger } from '@nestjs/common'
import { messageOf } from '../periodic.ts'
import { DropSlots } from '../slots/drop-slots.ts'
import { type Reservation, ReservationsRepository } from './reservations.repository.ts'

@Injectable()
export class Releases {
  private readonly logger = new Logger(Releases.name)

  constructor(
    private readonly reservations: ReservationsRepository,
    private readonly slots: DropSlots,
  ) {}

  async expireDue(dropId: number, limit: number): Promise<number> {
    const { expired, slots } = await this.reservations.expireDue(dropId, limit)
    await this.giveBack(dropId, slots)
    return expired
  }

  async cancel(id: string, accountId: string): Promise<Reservation | undefined> {
    const cancelled = await this.reservations.cancel(id, accountId)
    if (!cancelled) return undefined
    if (cancelled.slot !== null) await this.giveBack(cancelled.dropId, [cancelled.slot])
    return cancelled.reservation
  }

  private async giveBack(dropId: number, slots: readonly number[]): Promise<void> {
    if (slots.length === 0) return
    try {
      await this.slots.giveBack(dropId, slots)
    } catch (error) {
      this.logger.warn(
        `drop ${String(dropId)} released slots ${slots.join(', ')} without giving them back to Redis, which the reconciler repairs: ${messageOf(error)}`,
      )
    }
  }
}
