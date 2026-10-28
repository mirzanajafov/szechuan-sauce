import type { ConfiguredDrop } from '../drops/drop-configs.ts'
import type { Reservation } from '../reservations/reservations.repository.ts'

export interface Purchase {
  drop: ConfiguredDrop
  accountId: string
  idempotencyKey: string
  reservationId: string
  deadline: number
}

export type GateOutcome =
  | { kind: 'created'; reservation: Reservation }
  | { kind: 'existing'; reservation: Reservation }
  | { kind: 'sold_out'; final: boolean }
  | { kind: 'out_of_time' }

export interface PurchaseGate {
  purchase(purchase: Purchase): Promise<GateOutcome>
}
