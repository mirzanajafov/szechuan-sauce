'use client'

import type { CancelAnswer, DemoDrop, JoinAnswer, PayAnswer, PurchaseAnswer, ReservationView, StatusAnswer } from '@szechuan/contracts'
import { useEffect, useRef, useState } from 'react'
import type { Challenge, SignedOut, Wait } from '../server/buyer-api.ts'
import { buy, cancel, checkLine, checkPurchase, joinAsBuyer, joinLine, pay, takeChallenge } from './buyer-actions.ts'
import { aSolver, solvedIn } from './pow/solving.ts'
import { LineOf, secondsLeft, timerOf } from './status-line.tsx'

interface Ticket {
  ticket: string
  solvedMs: number
}

interface InLine extends Ticket {
  name: 'in_line'
  ahead: number | undefined
}

interface Admitted extends Ticket {
  name: 'admitted'
  admission: string
  until: number
}

type Step =
  | { name: 'idle'; note?: string }
  | { name: 'working'; doing: string }
  | { name: 'ready'; note?: string }
  | InLine
  | Admitted
  | { name: 'queued'; requestId: string }
  | { name: 'holding'; reservation: ReservationView; note?: string }
  | { name: 'paid'; reservation: ReservationView }
  | { name: 'stopped'; why: string }
  | { name: 'waiting'; why: string; until: number; then: Step }

interface Actions {
  join: () => void
  purchase: (admission?: string) => void
  pay: (reservation: ReservationView) => void
  letGo: (reservation: ReservationView) => void
  retry: (then: Step) => void
}

const shortestPollMs = 1000
const joinable = new Set(['scheduled', 'open', 'selling'])
const idle: Step = { name: 'idle' }
const signedOut: Step = { name: 'idle', note: 'Your session ended. Join again to buy.' }
const ended: Step = { name: 'stopped', why: 'The drop has ended.' }
const busyNote = 'The shop is busy. Try again in a moment.'

const working = (doing: string): Step => ({ name: 'working', doing })

const stopped = (why: string): Step => ({ name: 'stopped', why })

function waiting({ outcome, retryAfterMs }: Wait, then: Step, limited = 'Too many tries from this address.'): Step {
  return {
    name: 'waiting',
    why: outcome === 'rate_limited' ? limited : 'The shop is busy.',
    until: Date.now() + retryAfterMs,
    then,
  }
}

function fromReservation(reservation: ReservationView): Step {
  if (reservation.status === 'held') return { name: 'holding', reservation }
  if (reservation.status === 'confirmed') return { name: 'paid', reservation }
  return stopped(reservation.status === 'expired' ? 'Your hold ran out before it was paid.' : 'You let your hold go.')
}

function afterChallenge(answer: Exclude<Challenge, { outcome: 'issued' }>): Step {
  if (answer.outcome === 'closed') return stopped('The waiting room is not open.')
  if (answer.outcome === 'signed_out') return signedOut
  return waiting(answer, idle)
}

function afterJoin(answer: JoinAnswer | SignedOut, solvedMs: number): Step {
  switch (answer.outcome) {
    case 'joined':
      return { name: 'in_line', ticket: answer.ticket, ahead: undefined, solvedMs }
    case 'refused':
      return stopped('The line refused your proof of work.')
    case 'capped':
      return stopped('This address has joined this drop as many times as it may.')
    case 'not_open':
      return stopped('The waiting room is not open yet.')
    case 'ended':
      return ended
    case 'rate_limited':
    case 'busy':
      return waiting(answer, idle)
    case 'signed_out':
      return signedOut
  }
}

function afterLine(answer: StatusAnswer | SignedOut, line: Ticket): { next?: Step; retryMs?: number } {
  const { ticket, solvedMs } = line
  switch (answer.outcome) {
    case 'waiting':
      return { next: { name: 'in_line', ticket, solvedMs, ahead: answer.ahead }, retryMs: answer.retryAfterMs }
    case 'too_early':
    case 'busy':
      return { retryMs: answer.retryAfterMs }
    case 'admitted':
      return { next: { name: 'admitted', ticket, solvedMs, admission: answer.admission, until: Date.parse(answer.expiresAt) }, retryMs: shortestPollMs }
    case 'lapsed':
      return { next: stopped('Your turn came and went before you bought.') }
    case 'sold_out':
      return { next: stopped('Sold out before your turn came.') }
    case 'refused':
      return { next: stopped('The line did not accept your ticket.') }
    case 'ended':
      return { next: ended }
    case 'signed_out':
      return { next: signedOut }
  }
}

function afterPurchase(answer: PurchaseAnswer | SignedOut): Step {
  switch (answer.outcome) {
    case 'held':
    case 'replay':
    case 'already_reserved':
      return fromReservation(answer.reservation)
    case 'queued':
      return { name: 'queued', requestId: answer.requestId }
    case 'sold_out':
      return answer.final ? stopped('Sold out.') : { name: 'ready', note: 'Sold out for now. A hold that runs out goes back on sale, so you can try again.' }
    case 'ended':
      return ended
    case 'not_started':
      return { name: 'ready', note: 'Selling has not started yet.' }
    case 'not_admitted':
      return stopped('This drop sells only to buyers let in from the line, and your turn is not valid any more.')
    case 'rate_limited':
    case 'busy':
      return waiting(answer, { name: 'ready' })
    case 'signed_out':
      return signedOut
  }
}

function afterPayment(answer: PayAnswer | SignedOut, reservation: ReservationView): Step {
  switch (answer.outcome) {
    case 'confirmed':
      return { name: 'paid', reservation: answer.reservation }
    case 'payment_failed':
      return { name: 'holding', reservation, note: 'The payment failed. You can try again while the hold lasts.' }
    case 'in_progress':
      return { name: 'holding', reservation, note: 'The payment is still going through. Press Pay again in a moment.' }
    case 'too_late':
      return stopped('Your hold ran out before the payment went through.')
    case 'busy':
      return { name: 'holding', reservation, note: busyNote }
    case 'signed_out':
      return signedOut
  }
}

function afterCancel(answer: CancelAnswer | SignedOut, reservation: ReservationView): Step {
  if (answer.outcome === 'signed_out') return signedOut
  if (answer.outcome === 'busy') return { name: 'holding', reservation, note: busyNote }
  return fromReservation(answer.reservation)
}

export function Buyer({ drop, now }: { drop: DemoDrop; now: number | undefined }) {
  const [step, setStep] = useState<Step>(idle)
  const purchaseKey = useRef<string>(undefined)
  const paymentKey = useRef<string>(undefined)

  const failed = () => {
    setStep(stopped('Something went wrong on the way to the shop. Reload the page and try again.'))
  }

  const enterLine = async () => {
    setStep(working('Proving this is a browser, not a script.'))
    const issued = await takeChallenge(drop.id)
    if (issued.outcome !== 'issued') {
      setStep(afterChallenge(issued))
      return
    }
    const solver = aSolver()
    try {
      const { solution, ms } = await solvedIn(solver, { challenge: issued.challenge.challenge, difficulty: issued.challenge.difficulty })
      setStep(afterJoin(await joinLine(drop.id, issued.challenge.challenge, solution), ms))
    } finally {
      solver.terminate()
    }
  }

  const join = async () => {
    setStep(working('Making you an anonymous account.'))
    const joined = await joinAsBuyer()
    if (joined.outcome !== 'joined') setStep(waiting(joined, idle, 'This address has made as many accounts as it may for now.'))
    else if (drop.room) await enterLine()
    else setStep({ name: 'ready' })
  }

  const purchase = async (admission?: string) => {
    purchaseKey.current ??= crypto.randomUUID()
    setStep(working('Buying.'))
    setStep(afterPurchase(await buy(drop.id, purchaseKey.current, admission)))
  }

  const payFor = async (reservation: ReservationView) => {
    paymentKey.current ??= crypto.randomUUID()
    setStep(working('Paying.'))
    const answer = await pay(reservation.id, paymentKey.current)
    if (answer.outcome === 'payment_failed') paymentKey.current = undefined
    setStep(afterPayment(answer, reservation))
  }

  const letGo = async (reservation: ReservationView) => {
    setStep(working('Letting it go.'))
    setStep(afterCancel(await cancel(reservation.id), reservation))
  }

  const inLine = step.name === 'in_line' || step.name === 'admitted' ? step : undefined
  useEffect(() => {
    if (!inLine) return undefined
    let left = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      const { next, retryMs } = afterLine(await checkLine(drop.id, inLine.ticket), inLine)
      if (left) return
      if (next) setStep(next)
      if (retryMs !== undefined) timer = setTimeout(() => void poll().catch(failed), Math.max(shortestPollMs, retryMs))
    }
    timer = setTimeout(() => void poll().catch(failed), 0)
    return () => {
      left = true
      clearTimeout(timer)
    }
  }, [inLine?.ticket])

  const queued = step.name === 'queued' ? step : undefined
  useEffect(() => {
    if (!queued) return undefined
    const timer = setTimeout(() => {
      checkPurchase(queued.requestId).then((answer) => {
        setStep(afterPurchase(answer))
      }, failed)
    }, shortestPollMs)
    return () => {
      clearTimeout(timer)
    }
  }, [queued])

  const actions: Actions = {
    join: () => void join().catch(failed),
    purchase: (admission) => void purchase(admission).catch(failed),
    pay: (reservation) => void payFor(reservation).catch(failed),
    letGo: (reservation) => void letGo(reservation).catch(failed),
    retry: (then) => {
      setStep(then)
    },
  }

  return (
    <section aria-labelledby="buyer">
      <h2 id="buyer">Buy one yourself</h2>
      <BuyerStep step={step} drop={drop} now={now} actions={actions} />
    </section>
  )
}

function BuyerStep({ step, drop, now, actions }: { step: Step; drop: DemoDrop; now: number | undefined; actions: Actions }) {
  switch (step.name) {
    case 'idle':
      return joinable.has(drop.status) ? (
        <>
          {step.note && <p role="status">{step.note}</p>}
          <button type="button" onClick={actions.join}>
            Join as a buyer
          </button>
          <p className="muted">An anonymous account, made for this browser and kept for a day.</p>
        </>
      ) : (
        <p className="muted">Buying opens with the next drop.</p>
      )
    case 'working':
      return <p role="status">{step.doing}</p>
    case 'ready': {
      const selling = drop.status === 'selling'
      return (
        <>
          {step.note && <p role="status">{step.note}</p>}
          <button
            type="button"
            disabled={!selling}
            onClick={() => {
              actions.purchase()
            }}
          >
            Buy a packet
          </button>
          {!selling && (
            <LineOf line={{ state: 'You can buy once selling starts.', timer: timerOf('Selling starts in', secondsLeft(Date.parse(drop.startsAt), now)) }} />
          )}
        </>
      )
    }
    case 'in_line':
      return (
        <>
          <LineOf
            line={{
              state: step.ahead === undefined ? 'You are in the line.' : `You are in the line, with ${step.ahead.toLocaleString('en-US')} ahead of you.`,
            }}
          />
          <p className="muted">Your browser proved itself in {(step.solvedMs / 1000).toFixed(1)} s.</p>
        </>
      )
    case 'admitted':
      return (
        <>
          <LineOf line={{ state: 'It is your turn.', timer: timerOf('Buy within', secondsLeft(step.until, now)) }} />
          <button
            type="button"
            onClick={() => {
              actions.purchase(step.admission)
            }}
          >
            Buy a packet
          </button>
        </>
      )
    case 'queued':
      return <p role="status">Your request is in the queue.</p>
    case 'holding':
      return (
        <>
          <LineOf
            line={{ state: step.note ?? 'A packet is held for you.', timer: timerOf('Pay within', secondsLeft(Date.parse(step.reservation.expiresAt), now)) }}
          />
          <button
            type="button"
            onClick={() => {
              actions.pay(step.reservation)
            }}
          >
            Pay
          </button>{' '}
          <button
            type="button"
            className="quiet"
            onClick={() => {
              actions.letGo(step.reservation)
            }}
          >
            Let it go
          </button>
        </>
      )
    case 'paid':
      return (
        <>
          <p role="status">Paid, and the packet is yours.</p>
          <p className="muted">
            The verdict&apos;s end-state check covers this order: nothing oversold and no stock lost. Its check of what each buyer was told covers the simulated
            crowd only.
          </p>
        </>
      )
    case 'stopped':
      return <p role="status">{step.why}</p>
    case 'waiting': {
      const left = secondsLeft(step.until, now)
      return (
        <>
          <LineOf line={{ state: step.why, timer: timerOf('Try again in', left) }} />
          <button
            type="button"
            disabled={left === undefined || left > 0}
            onClick={() => {
              actions.retry(step.then)
            }}
          >
            Try again
          </button>
        </>
      )
    }
  }
}
