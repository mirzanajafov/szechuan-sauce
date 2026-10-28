import { Module } from '@nestjs/common'
import { DropsModule } from '../drops/drops.module.ts'
import { ReservationsModule } from '../reservations/reservations.module.ts'
import { NaiveGate } from './naive.gate.ts'
import { PurchasesController } from './purchases.controller.ts'
import { PurchasesService } from './purchases.service.ts'
import { UpdateGate } from './update.gate.ts'

@Module({
  imports: [DropsModule, ReservationsModule],
  controllers: [PurchasesController],
  providers: [PurchasesService, NaiveGate, UpdateGate],
})
export class PurchasesModule {}
