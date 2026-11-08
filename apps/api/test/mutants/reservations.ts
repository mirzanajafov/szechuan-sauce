import { Injectable } from '@nestjs/common'
import { Releases } from '../../src/reservations/releases.ts'
import { ReservationsRepository } from '../../src/reservations/reservations.repository.ts'
import { DropSlots } from '../../src/slots/drop-slots.ts'

@Injectable()
export class ExpiresWithoutGivingBack extends Releases {
  constructor(
    private readonly repository: ReservationsRepository,
    slots: DropSlots,
  ) {
    super(repository, slots)
  }

  override async expireDue(dropId: number, limit: number): Promise<number> {
    return (await this.repository.expireDue(dropId, limit)).expired
  }
}

export class SweepsByDeadlineAlone extends ReservationsRepository {
  protected override dueStatus(): string {
    return 'true'
  }
}

export class ConfirmsAnyStatus extends ReservationsRepository {
  protected override confirmableStatus(): string {
    return 'true'
  }
}
