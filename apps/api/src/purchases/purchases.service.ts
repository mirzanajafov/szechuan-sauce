import { randomUUID } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import type { PollAnswer, PurchaseAnswer } from '@szechuan/contracts'
import { busy } from '../busy.ts'
import { longestPurchaseMs } from '../config.ts'
import { type ConfiguredDrop, DropConfigs } from '../drops/drop-configs.ts'
import type { Approach } from '../drops/drop-status.ts'
import type { QueuedRequest } from '../queue/purchase-requests.repository.ts'
import { view } from '../reservations/reservation-view.ts'
import { isSecondForAccount, type Reservation, ReservationsRepository } from '../reservations/reservations.repository.ts'
import { ForUpdateGate } from './for-update.gate.ts'
import { NaiveGate } from './naive.gate.ts'
import { OptimisticGate } from './optimistic.gate.ts'
import type { GateOutcome, PurchaseGate } from './purchase-gate.ts'
import { QueueGate } from './queue.gate.ts'
import { RedisGate } from './redis.gate.ts'
import { UpdateGate } from './update.gate.ts'

export interface PurchaseRequest {
  dropId: number
  accountId: string
  idempotencyKey: string
}

@Injectable()
export class PurchasesService {
  private readonly gates: Record<Approach, PurchaseGate>

  constructor(
    private readonly configs: DropConfigs,
    private readonly reservations: ReservationsRepository,
    naive: NaiveGate,
    update: UpdateGate,
    forUpdate: ForUpdateGate,
    optimistic: OptimisticGate,
    redis: RedisGate,
    private readonly queue: QueueGate,
  ) {
    this.gates = { naive, update, for_update: forUpdate, optimistic, redis, queue }
  }

  async purchase(request: PurchaseRequest): Promise<PurchaseAnswer | undefined> {
    const drop = await this.configs.find(request.dropId)
    return drop && (await this.purchaseFrom(drop, request))
  }

  async poll(requestId: number, accountId: string): Promise<PollAnswer | undefined> {
    const request = await this.queue.poll(requestId, accountId, Date.now() + longestPurchaseMs)
    return request && pollAnswer(request)
  }

  private async purchaseFrom(drop: ConfiguredDrop, request: PurchaseRequest): Promise<PurchaseAnswer> {
    const checkedAt = Date.now()
    if (checkedAt < drop.startsAt.getTime()) return { outcome: 'not_started', startsAt: drop.startsAt.toISOString() }
    if (checkedAt >= drop.endsAt.getTime()) {
      const outcome = await this.afterTheEnd(drop, request.accountId)
      return outcome ? answer(outcome, request.idempotencyKey) : { outcome: 'ended' }
    }
    if (drop.room) return { outcome: 'not_admitted' }
    const { accountId, idempotencyKey } = request
    const outcome = await this.gates[drop.approach]
      .purchase({ drop, accountId, idempotencyKey, reservationId: randomUUID(), deadline: checkedAt + longestPurchaseMs })
      .catch(async (error: unknown) => {
        if (!isSecondForAccount(error)) throw error
        return this.raceWinner(drop.id, accountId)
      })
    return answer(outcome, idempotencyKey)
  }

  private async afterTheEnd(drop: ConfiguredDrop, accountId: string): Promise<GateOutcome | undefined> {
    if (drop.approach === 'queue') return this.queue.afterTheEnd(drop.id, accountId)
    const reservation = await this.reservations.findForAccount(drop.id, accountId)
    return reservation && { kind: 'existing', reservation }
  }

  private async raceWinner(dropId: number, accountId: string): Promise<GateOutcome> {
    const reservation = await this.reservations.findForAccount(dropId, accountId)
    if (!reservation) throw new Error(`account ${accountId} lost a race to a reservation that is not there`)
    return { kind: 'existing', reservation }
  }
}

function answer(outcome: GateOutcome, idempotencyKey: string): PurchaseAnswer {
  switch (outcome.kind) {
    case 'created':
      return { outcome: 'held', reservation: view(outcome.reservation) }
    case 'existing':
      return answerExisting(outcome.reservation, idempotencyKey)
    case 'sold_out':
      return { outcome: 'sold_out', final: outcome.final }
    case 'queued':
      return { outcome: 'queued', requestId: String(outcome.requestId) }
    case 'gave_up':
      return busy
  }
}

function answerExisting(reservation: Reservation, idempotencyKey: string): PurchaseAnswer {
  return { outcome: reservation.idempotencyKey === idempotencyKey ? 'replay' : 'already_reserved', reservation: view(reservation) }
}

function pollAnswer({ id, decision }: QueuedRequest): PollAnswer {
  switch (decision.status) {
    case 'pending':
      return { outcome: 'queued', requestId: String(id) }
    case 'sold_out':
      return { outcome: 'sold_out', final: true }
    case 'reserved':
      return { outcome: 'held', reservation: view(decision.reservation) }
  }
}
