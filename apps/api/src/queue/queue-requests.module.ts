import { Module } from '@nestjs/common'
import { PurchaseRequestsRepository } from './purchase-requests.repository.ts'
import { RequestDecisions } from './request-decisions.ts'

@Module({
  providers: [PurchaseRequestsRepository, RequestDecisions],
  exports: [PurchaseRequestsRepository, RequestDecisions],
})
export class QueueRequestsModule {}
