import { Module } from '@nestjs/common'
import { DropsModule } from '../drops/drops.module.ts'
import { ReservationsModule } from '../reservations/reservations.module.ts'
import { SlotsModule } from '../slots/slots.module.ts'
import { ForUpdateGate } from './for-update.gate.ts'
import { NaiveGate } from './naive.gate.ts'
import { OptimisticGate } from './optimistic.gate.ts'
import { PurchasesController } from './purchases.controller.ts'
import { PurchasesService } from './purchases.service.ts'
import { RedisGate } from './redis.gate.ts'
import { UpdateGate } from './update.gate.ts'

@Module({
  imports: [DropsModule, ReservationsModule, SlotsModule],
  controllers: [PurchasesController],
  providers: [PurchasesService, NaiveGate, UpdateGate, ForUpdateGate, OptimisticGate, RedisGate],
})
export class PurchasesModule {}
