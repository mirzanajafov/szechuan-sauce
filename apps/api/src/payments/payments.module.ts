import { Module } from '@nestjs/common'
import { PaymentsRepository } from './payments.repository.ts'

@Module({
  providers: [PaymentsRepository],
  exports: [PaymentsRepository],
})
export class PaymentsModule {}
