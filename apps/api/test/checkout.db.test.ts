import { setTimeout as delay } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import type { PayAnswer, PurchaseAnswer } from '@szechuan/contracts'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { type Charge, PaymentProvider } from '../src/payments/payment-provider.ts'
import { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import type { SessionClaims } from '../src/sessions/session-tokens.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { aBuyer, availableIn, insertHold, insertPendingPayment, insertReservation, statusCounts } from './support/fixtures.ts'
import { cancel, signed } from './support/requests.ts'

class ScriptedPayments extends PaymentProvider {
  readonly script: (() => Promise<Charge>)[] = []
  charges = 0

  charge(): Promise<Charge> {
    this.charges += 1
    const next = this.script.shift()
    if (!next) throw new Error('no charge was scripted')
    return next()
  }
}

let db: TestDatabase
let app: NestFastifyApplication
let drops: DropsRepository
const payments = new ScriptedPayments()
const charged = (charge: Charge) => () => Promise.resolve(charge)

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  const module = await Test.createTestingModule({ imports: [AppModule.register(apiConfig(db.url))] })
    .overrideProvider(PaymentProvider)
    .useValue(payments)
    .compile()
  app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
  await app.init()
  drops = app.get(DropsRepository)
  return () => app.close()
})

function post(url: string, buyer: SessionClaims, key?: string) {
  return app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${signed(buyer)}`, ...(key && { 'idempotency-key': key }) } })
}

async function pay(reservationId: string, buyer: SessionClaims, key = 'pay-00000001') {
  const response = await post(`/reservations/${reservationId}/pay`, buyer, key)
  return { status: response.statusCode, answer: response.json<PayAnswer>() }
}

async function aHold(stock = 5): Promise<{ dropId: number; buyer: SessionClaims; reservationId: string }> {
  const dropId = await drops.create(aDrop({ stock }))
  const buyer = await aBuyer(db.pool)
  const answer = (await post(`/drops/${String(dropId)}/purchase`, buyer, 'buy-00000001')).json<PurchaseAnswer>()
  if (answer.outcome !== 'held') throw new Error(`the purchase was answered ${answer.outcome}`)
  return { dropId, buyer, reservationId: answer.reservation.id }
}

async function paymentsOf(reservationId: string): Promise<string[]> {
  const { rows } = await db.pool.query<{ status: string }>('SELECT status FROM payments WHERE reservation_id = $1 ORDER BY created_at', [reservationId])
  return rows.map((row) => row.status)
}

describe('paying for a hold', () => {
  it('confirms a hold that pays, and answers a retry with the same key with the same order without charging again', async () => {
    const { buyer, reservationId } = await aHold()
    payments.script.push(charged('succeeded'))
    const chargesBefore = payments.charges

    const first = await pay(reservationId, buyer)
    const retry = await pay(reservationId, buyer)

    expect(first).toMatchObject({ status: 200, answer: { outcome: 'confirmed', reservation: { id: reservationId, status: 'confirmed' } } })
    expect(retry).toEqual(first)
    expect(payments.charges - chargesBefore).toBe(1)
    expect(await paymentsOf(reservationId)).toEqual(['succeeded'])
  })

  it('answers a declined payment with 402, keeps the hold, and confirms a second try with a new key', async () => {
    const { buyer, reservationId } = await aHold()
    payments.script.push(charged('failed'), charged('succeeded'))

    expect(await pay(reservationId, buyer, 'pay-00000001')).toEqual({ status: 402, answer: { outcome: 'payment_failed' } })
    expect(await pay(reservationId, buyer, 'pay-00000002')).toMatchObject({ status: 200, answer: { outcome: 'confirmed' } })
    expect(await paymentsOf(reservationId)).toEqual(['failed', 'succeeded'])
  })

  it('refuses a second payment while the first is still with the provider', async () => {
    const { buyer, reservationId } = await aHold()
    let finish: (charge: Charge) => void = () => undefined
    payments.script.push(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )

    const first = pay(reservationId, buyer, 'pay-00000001')
    await expect.poll(() => paymentsOf(reservationId)).toEqual(['pending'])
    const second = await pay(reservationId, buyer, 'pay-00000002')
    finish('succeeded')

    expect(second).toEqual({ status: 409, answer: { outcome: 'in_progress' } })
    expect(await first).toMatchObject({ status: 200, answer: { outcome: 'confirmed' } })
  })

  it('refunds a payment that succeeds after the hold ran out, and answers 410', async () => {
    const dropId = await drops.create(aDrop())
    const buyer = await aBuyer(db.pool)
    const hold = await insertHold(db.pool, dropId, buyer.accountId, 200)
    payments.script.push(() => delay(400, 'succeeded'))

    const late = await pay(hold.id, buyer)

    expect(late).toMatchObject({ status: 410, answer: { outcome: 'too_late', reservation: { status: 'held' } } })
    expect(await paymentsOf(hold.id)).toEqual(['refunded'])
  })

  it('does not charge for a hold past its deadline that the sweeper has not reached yet', async () => {
    const dropId = await drops.create(aDrop())
    const buyer = await aBuyer(db.pool)
    const hold = await insertHold(db.pool, dropId, buyer.accountId, -100)
    const chargesBefore = payments.charges

    expect(await pay(hold.id, buyer)).toMatchObject({ status: 410, answer: { outcome: 'too_late' } })
    expect(payments.charges).toBe(chargesBefore)
    expect(await paymentsOf(hold.id)).toEqual([])
  })

  it('records a refund when a charge comes back after its payment was already failed as stale', async () => {
    const dropId = await drops.create(aDrop())
    const buyer = await aBuyer(db.pool)
    const hold = await insertHold(db.pool, dropId, buyer.accountId, 60_000)
    const paymentId = await insertPendingPayment(db.pool, hold.id)
    await db.pool.query("UPDATE payments SET status = 'failed', decided_at = now() WHERE id = $1", [paymentId])

    expect(await app.get(ReservationsRepository).confirmPaid(hold.id, paymentId)).toBe('payment_gone')
    expect(await paymentsOf(hold.id)).toEqual(['refunded'])
  })

  it('refunds a payment whose confirm comes after its hold was cancelled, and leaves the hold cancelled', async () => {
    const dropId = await drops.create(aDrop())
    const reservationId = await insertReservation(db.pool, { dropId, status: 'cancelled', expiresIn: '1 minute' })

    expect(await app.get(ReservationsRepository).confirmPaid(reservationId, await insertPendingPayment(db.pool, reservationId))).toBe('too_late')
    expect(await paymentsOf(reservationId)).toEqual(['refunded'])
    expect(await statusCounts(db.pool, dropId)).toEqual({ cancelled: 1 })
  })

  it('answers 410 to a payment for a hold that was cancelled, without charging', async () => {
    const { buyer, reservationId } = await aHold()
    await cancel(app, reservationId, buyer)
    const chargesBefore = payments.charges

    expect(await pay(reservationId, buyer)).toMatchObject({ status: 410, answer: { outcome: 'too_late', reservation: { status: 'cancelled' } } })
    expect(payments.charges).toBe(chargesBefore)
  })

  it("answers 404 to a payment for another account's hold", async () => {
    const { reservationId } = await aHold()

    expect((await pay(reservationId, await aBuyer(db.pool))).status).toBe(404)
  })
})

describe('cancelling a hold', () => {
  it('gives the unit back at once, and answers a second cancel with the state the hold ended in', async () => {
    const { dropId, buyer, reservationId } = await aHold(5)

    const first = await cancel(app, reservationId, buyer)
    const second = await cancel(app, reservationId, buyer)

    expect(first).toMatchObject({ status: 200, answer: { outcome: 'cancelled', reservation: { status: 'cancelled' } } })
    expect(second).toMatchObject({ status: 409, answer: { outcome: 'already_ended', reservation: { status: 'cancelled' } } })
    expect(await availableIn(db.pool, dropId)).toBe(5)
  })

  it("records the cancel before the hold's deadline", async () => {
    const { buyer, reservationId } = await aHold()

    expect(await cancel(app, reservationId, buyer)).toMatchObject({ status: 200 })

    const { rows } = await db.pool.query<{ before: boolean }>('SELECT released_at < expires_at AS before FROM reservations WHERE id = $1', [reservationId])
    expect(rows[0]?.before).toBe(true)
  })

  it('refuses to cancel a hold past its deadline, which the sweeper will expire instead', async () => {
    const dropId = await drops.create(aDrop())
    const buyer = await aBuyer(db.pool)
    const hold = await insertHold(db.pool, dropId, buyer.accountId, -100)

    expect(await cancel(app, hold.id, buyer)).toMatchObject({ status: 409, answer: { outcome: 'already_ended' } })
  })

  it('leaves an order alone', async () => {
    const { dropId, buyer, reservationId } = await aHold(5)
    payments.script.push(charged('succeeded'))
    await pay(reservationId, buyer)

    expect(await cancel(app, reservationId, buyer)).toMatchObject({ status: 409, answer: { outcome: 'already_ended', reservation: { status: 'confirmed' } } })
    expect(await availableIn(db.pool, dropId)).toBe(4)
  })
})
