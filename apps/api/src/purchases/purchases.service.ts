import { randomUUID } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import type { PurchaseAnswer } from '@szechuan/contracts'
import { busy } from '../busy.ts'
import { longestPurchaseMs } from '../config.ts'
import { type ConfiguredDrop, DropConfigs } from '../drops/drop-configs.ts'
import type { Approach } from '../drops/drop-status.ts'
import { view } from '../reservations/reservation-view.ts'
import { isSecondForAccount, type Reservation, ReservationsRepository } from '../reservations/reservations.repository.ts'
import { ForUpdateGate } from './for-update.gate.ts'
import { NaiveGate } from './naive.gate.ts'
import { OptimisticGate } from './optimistic.gate.ts'
import type { GateOutcome, PurchaseGate } from './purchase-gate.ts'
import { RedisGate } from './redis.gate.ts'
import { UpdateGate } from './update.gate.ts'

export interface PurchaseRequest {
  dropId: number
  accountId: string
  idempotencyKey: string
}

@Injectable()
export class PurchasesService {
  private readonly gates: Partial<Record<Approach, PurchaseGate>>

  constructor(
    private readonly configs: DropConfigs,
    private readonly reservations: ReservationsRepository,
    naive: NaiveGate,
    update: UpdateGate,
    forUpdate: ForUpdateGate,
    optimistic: OptimisticGate,
    redis: RedisGate,
  ) {
    this.gates = { naive, update, for_update: forUpdate, optimistic, redis }
  }

  async purchase(request: PurchaseRequest): Promise<PurchaseAnswer | undefined> {
    const drop = await this.configs.find(request.dropId)
    return drop && (await this.purchaseFrom(drop, request))
  }

  private async purchaseFrom(drop: ConfiguredDrop, request: PurchaseRequest): Promise<PurchaseAnswer> {
    const checkedAt = Date.now()
    if (checkedAt < drop.startsAt.getTime()) return { outcome: 'not_started', startsAt: drop.startsAt.toISOString() }
    if (checkedAt >= drop.endsAt.getTime()) {
      const reservation = await this.reservations.findForAccount(drop.id, request.accountId)
      return reservation ? answerExisting(reservation, request.idempotencyKey) : { outcome: 'ended' }
    }
    if (drop.room) return { outcome: 'not_admitted' }
    const gate = this.gates[drop.approach]
    if (!gate) throw new Error(`there is no purchase gate for ${drop.approach} yet`)
    const { accountId, idempotencyKey } = request
    const outcome = await gate
      .purchase({ drop, accountId, idempotencyKey, reservationId: randomUUID(), deadline: checkedAt + longestPurchaseMs })
      .catch(async (error: unknown) => {
        if (!isSecondForAccount(error)) throw error
        return this.raceWinner(drop.id, accountId)
      })
    return answer(outcome, idempotencyKey)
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
    case 'gave_up':
      return busy
  }
}

function answerExisting(reservation: Reservation, idempotencyKey: string): PurchaseAnswer {
  return { outcome: reservation.idempotencyKey === idempotencyKey ? 'replay' : 'already_reserved', reservation: view(reservation) }
}
