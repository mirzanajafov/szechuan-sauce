import { Module } from '@nestjs/common'
import { PaymentProvider, SimulatedPayments } from './payment-provider.ts'
import { PaymentsRepository } from './payments.repository.ts'

@Module({
  providers: [PaymentsRepository, { provide: PaymentProvider, useClass: SimulatedPayments }],
  exports: [PaymentsRepository, PaymentProvider],
})
export class PaymentsModule {}
