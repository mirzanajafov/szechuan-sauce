import { Module } from '@nestjs/common'
import { ReservationsRepository } from './reservations.repository.ts'

@Module({
  providers: [ReservationsRepository],
  exports: [ReservationsRepository],
})
export class ReservationsModule {}
