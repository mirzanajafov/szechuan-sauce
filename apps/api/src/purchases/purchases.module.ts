import { Module } from '@nestjs/common'
import { DropsModule } from '../drops/drops.module.ts'
import { QueueRequestsModule } from '../queue/queue-requests.module.ts'
import { ReservationsModule } from '../reservations/reservations.module.ts'
import { AdmissionsModule } from '../room/admissions.module.ts'
import { OutstandingModule } from '../room/outstanding.module.ts'
import { SlotsModule } from '../slots/slots.module.ts'
import { ForUpdateGate } from './for-update.gate.ts'
import { NaiveGate } from './naive.gate.ts'
import { OptimisticGate } from './optimistic.gate.ts'
import { PurchaseRequestsController } from './purchase-requests.controller.ts'
import { PurchasesController } from './purchases.controller.ts'
import { PurchasesService } from './purchases.service.ts'
import { QueueGate } from './queue.gate.ts'
import { RedisGate } from './redis.gate.ts'
import { UpdateGate } from './update.gate.ts'

@Module({
  imports: [DropsModule, ReservationsModule, SlotsModule, QueueRequestsModule, AdmissionsModule, OutstandingModule],
  controllers: [PurchasesController, PurchaseRequestsController],
  providers: [PurchasesService, NaiveGate, UpdateGate, ForUpdateGate, OptimisticGate, RedisGate, QueueGate],
})
export class PurchasesModule {}
