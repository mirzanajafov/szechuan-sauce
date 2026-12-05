import { type IssuedChallenge, payAnswer, purchaseAnswer, type ReservationView } from '@szechuan/contracts'
import { now, sleepUntil } from './clock.ts'
import type { Random } from './random.ts'
import type { Client, Recorder } from './records.ts'
import { maxRetries, retryable, retryAt } from './retries.ts'
import { enterTheRoom } from './room.ts'
import type { SolveTimes } from './solve-times.ts'

export interface Human {
  buyer: number
  client: Client
  token: string
  dropId: number
  arrivesAt: number
  endsAt: number
  random: Random
  room?: SolveTimes
  mintChallenge?: () => IssuedChallenge
}

export interface Habits {
  pressesTwice: boolean
  pressesAgainAfterHold: boolean
  pressesWithAnotherKey: boolean
  walksAway: boolean
  thinksMs: number
  paysTwice: boolean
  reacts: boolean
  pressesAgainAtTheStart: boolean
}

export function humanHabits(random: Random): Habits {
  return {
    pressesTwice: random.chance(0.02),
    pressesAgainAfterHold: random.chance(0.02),
    pressesWithAnotherKey: random.chance(0.01),
    walksAway: random.chance(0.05),
    thinksMs: random.between(500, 3000),
    paysTwice: random.chance(0.02),
    reacts: true,
    pressesAgainAtTheStart: false,
  }
}

export const scriptHabits: Habits = {
  pressesTwice: false,
  pressesAgainAfterHold: false,
  pressesWithAnotherKey: false,
  walksAway: false,
  thinksMs: 0,
  paysTwice: false,
  reacts: false,
  pressesAgainAtTheStart: false,
}

export const giveUpOnSoldOutMs = 60_000
const waitedPollMs = 1000
const decidedAfterTheEndMs = 10_000

export async function actAsHuman(human: Human, recorder: Recorder, habits: Habits = humanHabits(human.random)): Promise<void> {
  const { random } = human
  let keys = 0
  const newKey = (): string => `buyer-${String(human.buyer)}-key-${String((keys += 1))}`
  const authorization = `Bearer ${human.token}`
  const sender = { buyer: human.buyer, client: human.client }

  const admitted = human.room === undefined ? null : await enterTheRoom({ ...human, solveTimes: human.room }, recorder, authorization)
  if (admitted === undefined) return
  const admission = admitted?.admission
  const firstPressAt = admitted === null ? human.arrivesAt : admitted.admittedAt + (habits.reacts ? random.between(200, 2000) : 0)

  const purchase = async (key: string, at: number) => {
    const record = await recorder.send(
      sender,
      'purchase',
      key,
      {
        method: 'POST',
        path: `/drops/${String(human.dropId)}/purchase`,
        headers: { authorization, 'idempotency-key': key, ...(admission !== undefined && { admission }) },
      },
      at,
    )
    return purchaseAnswer(record.answer)
  }

  const poll = (requestId: string) =>
    recorder.send(sender, 'poll', null, { method: 'GET', path: `/purchase-requests/${requestId}`, headers: { authorization } }, now(), requestId)

  const awaitDecision = async (requestId: string): Promise<ReservationView | undefined> => {
    let failures = 0
    while (now() < human.endsAt + decidedAfterTheEndMs) {
      const record = await poll(requestId)
      const answer = purchaseAnswer(record.answer)
      if (answer?.outcome === 'held') return answer.reservation
      if (answer?.outcome === 'sold_out') return undefined
      if (answer?.outcome === 'queued' && record.leftQueueAt !== null && record.endedAt - record.leftQueueAt >= waitedPollMs) {
        failures = 0
        continue
      }
      failures += 1
      if (failures > maxRetries) return undefined
      await sleepUntil(retryAt(random, failures, retryable(answer) ? answer?.retryAfterMs : undefined))
    }
    return undefined
  }

  const pay = async (reservation: ReservationView, key: string) => {
    const record = await recorder.send(
      sender,
      'pay',
      key,
      { method: 'POST', path: `/reservations/${reservation.id}/pay`, headers: { authorization, 'idempotency-key': key } },
      now(),
    )
    return payAnswer(record.answer)
  }

  const cancel = (reservation: ReservationView) =>
    recorder.send(sender, 'cancel', null, { method: 'POST', path: `/reservations/${reservation.id}/cancel`, headers: { authorization } }, now())

  const obtainHold = async (key: string): Promise<ReservationView | undefined> => {
    let at = firstPressAt
    let failures = 0
    let soldOutSince: number | undefined
    for (;;) {
      await sleepUntil(at)
      const answer = await purchase(key, at)
      if (retryable(answer)) {
        failures += 1
        if (failures > maxRetries) return undefined
        at = retryAt(random, failures, answer?.retryAfterMs)
        continue
      }
      switch (answer.outcome) {
        case 'held':
        case 'replay':
        case 'already_reserved':
          return answer.reservation
        case 'queued':
          return awaitDecision(answer.requestId)
        case 'not_started':
          failures += 1
          if (failures > maxRetries) return undefined
          at = Math.max(Date.parse(answer.startsAt), now()) + (habits.pressesAgainAtTheStart ? 0 : random.lognormal(250, 0.5))
          break
        case 'sold_out':
          soldOutSince ??= now()
          if (answer.final || now() - soldOutSince > giveUpOnSoldOutMs) return undefined
          at = now() + random.between(2000, 4000)
          break
        default:
          return undefined
      }
    }
  }

  const payFor = async (reservation: ReservationView): Promise<void> => {
    let key = newKey()
    let declined = 0
    let failures = 0
    for (;;) {
      const answer = await pay(reservation, key)
      switch (answer?.outcome) {
        case 'confirmed':
          if (habits.paysTwice) await pay(reservation, key)
          return
        case 'too_late':
          return
        case 'payment_failed':
          declined += 1
          if (declined === 2) {
            await cancel(reservation)
            return
          }
          key = newKey()
          break
        case 'busy':
        case 'in_progress':
        case undefined:
          failures += 1
          if (failures > maxRetries) return
          await sleepUntil(retryAt(random, failures, answer?.outcome === 'busy' ? answer.retryAfterMs : undefined))
      }
    }
  }

  const key = newKey()
  const twin = habits.pressesTwice ? sleepUntil(firstPressAt).then(() => purchase(key, firstPressAt)) : undefined
  const reservation = await obtainHold(key)
  await twin
  if (!reservation) return
  if (habits.pressesAgainAfterHold) await purchase(key, now())
  if (habits.pressesWithAnotherKey) await purchase(newKey(), now())
  if (habits.walksAway) return
  await sleepUntil(now() + habits.thinksMs)
  await payFor(reservation)
}
