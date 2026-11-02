import { Module } from '@nestjs/common'
import { SlotsModule } from '../slots/slots.module.ts'
import { Releases } from './releases.ts'
import { ReservationsRepository } from './reservations.repository.ts'

@Module({
  imports: [SlotsModule],
  providers: [ReservationsRepository, Releases],
  exports: [ReservationsRepository, Releases],
})
export class ReservationsModule {}
