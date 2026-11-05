import { Injectable } from '@nestjs/common'
import { queuePollMs, queueWaitMs } from '../config.ts'
import { PurchaseRequestsRepository, type QueuedRequest } from '../queue/purchase-requests.repository.ts'
import { RequestDecisions } from '../queue/request-decisions.ts'
import type { GateOutcome, Purchase, PurchaseGate } from './purchase-gate.ts'

@Injectable()
export class QueueGate implements PurchaseGate {
  constructor(
    private readonly requests: PurchaseRequestsRepository,
    private readonly decisions: RequestDecisions,
  ) {}

  async purchase({ drop, accountId, idempotencyKey, deadline }: Purchase): Promise<GateOutcome> {
    const heard = await this.decisions.ready()
    const enqueued = await this.requests.enqueue(drop.id, accountId, idempotencyKey)
    if (!enqueued) return { kind: 'sold_out', final: true }
    const { id, decision } = await this.decisions.decided(enqueued.request, Math.min(queueWaitMs, deadline - Date.now()), heard)
    switch (decision.status) {
      case 'pending':
        return { kind: 'queued', requestId: id }
      case 'sold_out':
        return { kind: 'sold_out', final: true }
      case 'reserved':
        return { kind: enqueued.created ? 'created' : 'existing', reservation: decision.reservation }
    }
  }

  async poll(requestId: number, accountId: string): Promise<QueuedRequest | undefined> {
    const heard = await this.decisions.ready()
    const request = await this.requests.find(requestId, accountId)
    return request && this.decisions.decided(request, queuePollMs, heard)
  }
}
