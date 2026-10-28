import type { ReservationView } from '@szechuan/contracts'
import { payAnswer, purchaseAnswer } from './answers.ts'
import { now, sleepUntil } from './clock.ts'
import type { Random } from './random.ts'
import type { Recorder } from './records.ts'

export interface Human {
  buyer: number
  token: string
  dropId: number
  arrivesAt: number
  random: Random
}

const maxRetries = 6
const longestBackoffMs = 8000
const giveUpOnSoldOutMs = 60_000

export async function actAsHuman(human: Human, recorder: Recorder): Promise<void> {
  const { random } = human
  const persona = {
    pressesTwice: random.chance(0.02),
    pressesAgainAfterHold: random.chance(0.02),
    pressesWithAnotherKey: random.chance(0.01),
    walksAway: random.chance(0.05),
    thinksMs: random.between(500, 3000),
    paysTwice: random.chance(0.02),
  }
  let keys = 0
  const newKey = (): string => `buyer-${String(human.buyer)}-key-${String((keys += 1))}`
  const backoff = (attempt: number): number => now() + random.between(0, Math.min(longestBackoffMs, 500 * 2 ** (attempt - 1)))
  const authorization = `Bearer ${human.token}`

  const purchase = async (key: string, at: number) => {
    const record = await recorder.send(
      human.buyer,
      'purchase',
      key,
      { method: 'POST', path: `/drops/${String(human.dropId)}/purchase`, headers: { authorization, 'idempotency-key': key } },
      at,
    )
    return purchaseAnswer(record.answer)
  }

  const pay = async (reservation: ReservationView, key: string) => {
    const record = await recorder.send(
      human.buyer,
      'pay',
      key,
      { method: 'POST', path: `/reservations/${reservation.id}/pay`, headers: { authorization, 'idempotency-key': key } },
      now(),
    )
    return payAnswer(record.answer)
  }

  const cancel = (reservation: ReservationView) =>
    recorder.send(human.buyer, 'cancel', null, { method: 'POST', path: `/reservations/${reservation.id}/cancel`, headers: { authorization } }, now())

  const obtainHold = async (key: string): Promise<ReservationView | undefined> => {
    let at = human.arrivesAt
    let failures = 0
    let soldOutSince: number | undefined
    for (;;) {
      await sleepUntil(at)
      const answer = await purchase(key, at)
      switch (answer?.outcome) {
        case 'held':
        case 'replay':
        case 'already_reserved':
          return answer.reservation
        case 'not_started':
          failures += 1
          if (failures > maxRetries) return undefined
          at = Math.max(Date.parse(answer.startsAt), now()) + random.lognormal(250, 0.5)
          break
        case 'sold_out':
          soldOutSince ??= now()
          if (answer.final || now() - soldOutSince > giveUpOnSoldOutMs) return undefined
          at = now() + random.between(2000, 4000)
          break
        case 'busy':
        case 'rate_limited':
        case undefined:
          failures += 1
          if (failures > maxRetries) return undefined
          at = Math.max(backoff(failures), now() + (answer?.retryAfterMs ?? 0))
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
          if (persona.paysTwice) await pay(reservation, key)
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
          await sleepUntil(Math.max(backoff(failures), now() + (answer?.outcome === 'busy' ? answer.retryAfterMs : 0)))
      }
    }
  }

  const key = newKey()
  const twin = persona.pressesTwice ? sleepUntil(human.arrivesAt).then(() => purchase(key, human.arrivesAt)) : undefined
  const reservation = await obtainHold(key)
  await twin
  if (!reservation) return
  if (persona.pressesAgainAfterHold) await purchase(key, now())
  if (persona.pressesWithAnotherKey) await purchase(newKey(), now())
  if (persona.walksAway) return
  await sleepUntil(now() + persona.thinksMs)
  await payFor(reservation)
}
