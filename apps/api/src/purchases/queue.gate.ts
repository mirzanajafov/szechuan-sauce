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
    const since = this.decisions.notifiesSoFar()
    const enqueued = await this.requests.enqueue(drop.id, accountId, idempotencyKey)
    if (!enqueued) return { kind: 'sold_out', final: true }
    const request = await this.decisions.waitFor(enqueued.request, since, queueWaitMs, deadline)
    return outcomeOf(request, enqueued.created)
  }

  async afterTheEnd(dropId: number, accountId: string): Promise<GateOutcome | undefined> {
    const request = await this.requests.findForAccount(dropId, accountId)
    return request && outcomeOf(request, false)
  }

  async poll(requestId: number, accountId: string, deadline: number): Promise<QueuedRequest | undefined> {
    const since = this.decisions.notifiesSoFar()
    const request = await this.requests.find(requestId, accountId)
    return request && this.decisions.waitFor(request, since, queuePollMs, deadline)
  }
}

function outcomeOf({ id, decision }: QueuedRequest, created: boolean): GateOutcome {
  switch (decision.status) {
    case 'pending':
      return { kind: 'queued', requestId: id }
    case 'sold_out':
      return { kind: 'sold_out', final: true }
    case 'reserved':
      return { kind: created ? 'created' : 'existing', reservation: decision.reservation }
  }
}
