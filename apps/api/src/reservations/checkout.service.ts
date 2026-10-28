import { Injectable } from '@nestjs/common'
import type { CancelAnswer, PayAnswer } from '@szechuan/contracts'
import { PaymentProvider } from '../payments/payment-provider.ts'
import { isPaymentTaken, type PaymentStatus, PaymentsRepository } from '../payments/payments.repository.ts'
import { view } from './reservation-view.ts'
import { type Reservation, ReservationsRepository } from './reservations.repository.ts'

@Injectable()
export class CheckoutService {
  constructor(
    private readonly reservations: ReservationsRepository,
    private readonly payments: PaymentsRepository,
    private readonly provider: PaymentProvider,
  ) {}

  async pay(reservationId: string, accountId: string, idempotencyKey: string): Promise<PayAnswer | undefined> {
    const hold = await this.reservations.findOwned(reservationId, accountId)
    if (!hold) return undefined
    const earlier = await this.payments.statusOf(reservationId, idempotencyKey)
    if (earlier) return answerPayment(earlier, hold)
    if (hold.status === 'confirmed') return { outcome: 'confirmed', reservation: view(hold) }
    if (!isPayable(hold)) return { outcome: 'too_late', reservation: view(hold) }

    let paymentId: string
    try {
      paymentId = await this.payments.start(reservationId, idempotencyKey)
    } catch (error) {
      if (!isPaymentTaken(error)) throw error
      const winner = (await this.payments.statusOf(reservationId, idempotencyKey)) ?? (await this.payments.liveStatusOf(reservationId)) ?? 'pending'
      return answerPayment(winner, await this.current(reservationId, accountId))
    }

    if ((await this.provider.charge()) === 'failed') {
      await this.payments.fail(paymentId)
      return { outcome: 'payment_failed' }
    }
    const outcome = await this.reservations.confirmPaid(reservationId, paymentId)
    if (outcome === 'payment_gone') return { outcome: 'payment_failed' }
    const settled = await this.current(reservationId, accountId)
    return outcome === 'confirmed' ? { outcome: 'confirmed', reservation: view(settled) } : { outcome: 'too_late', reservation: view(settled) }
  }

  async cancel(reservationId: string, accountId: string): Promise<CancelAnswer | undefined> {
    const cancelled = await this.reservations.cancel(reservationId, accountId)
    if (cancelled) return { outcome: 'cancelled', reservation: view(cancelled) }
    const reservation = await this.reservations.findOwned(reservationId, accountId)
    return reservation && { outcome: 'already_ended', reservation: view(reservation) }
  }

  private async current(reservationId: string, accountId: string): Promise<Reservation> {
    const reservation = await this.reservations.findOwned(reservationId, accountId)
    if (!reservation) throw new Error(`reservation ${reservationId} disappeared during its payment`)
    return reservation
  }
}

function isPayable(reservation: Reservation): boolean {
  return reservation.status === 'held' && reservation.expiresAt.getTime() > Date.now()
}

function answerPayment(status: PaymentStatus, reservation: Reservation): PayAnswer {
  switch (status) {
    case 'pending':
      return { outcome: 'in_progress' }
    case 'succeeded':
      return { outcome: 'confirmed', reservation: view(reservation) }
    case 'failed':
      return { outcome: 'payment_failed' }
    case 'refunded':
      return isPayable(reservation) ? { outcome: 'payment_failed' } : { outcome: 'too_late', reservation: view(reservation) }
  }
}
