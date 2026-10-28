import { Module } from '@nestjs/common'
import { PaymentsModule } from '../payments/payments.module.ts'
import { CheckoutService } from './checkout.service.ts'
import { ReservationsController } from './reservations.controller.ts'
import { ReservationsModule } from './reservations.module.ts'

@Module({
  imports: [ReservationsModule, PaymentsModule],
  controllers: [ReservationsController],
  providers: [CheckoutService],
})
export class ReservationsApiModule {}
