'use client'

import type { CancelAnswer, DemoDrop, JoinAnswer, PayAnswer, PurchaseAnswer, ReservationView, StatusAnswer, Wait } from '@szechuan/contracts'
import { useEffect, useRef, useState } from 'react'
import type { Challenge, SignedOut } from '../server/buyer-api.ts'
import { buy, cancel, checkLine, checkPurchase, joinAsBuyer, joinLine, pay, takeChallenge } from './buyer-actions.ts'
import { holdIsOver } from './hold.ts'
import { aSolver, solvedIn } from './pow/solving.ts'
import { count, LineOf, secondsLeft, timerOf } from './status-line.tsx'

interface Ticket {
  ticket: string
  solvedMs: number
}

interface InLine extends Ticket {
  name: 'in_line'
  ahead: number | undefined
  note?: string
}

interface Admitted extends Ticket {
  name: 'admitted'
  admission: string
  until: number
  note?: string
}

interface Ready {
  name: 'ready'
  note?: string
}

interface Holding {
  name: 'holding'
  reservation: ReservationView
  note?: string
}

type Buying = Ready | Admitted

type Step =
  | { name: 'idle'; note?: string }
  | { name: 'working'; doing: string }
  | Ready
  | InLine
  | Admitted
  | { name: 'queued'; requestId: string; from: Buying }
  | Holding
  | { name: 'paid'; reservation: ReservationView }
  | { name: 'stopped'; why: string }
  | { name: 'waiting'; why: string; until: number; then: Step }

interface Actions {
  join: () => void
  purchase: (from: Buying) => void
  pay: (holding: Holding) => void
  letGo: (holding: Holding) => void
  retry: (then: Step) => void
}

const shortestPollMs = 1000
const idle: Step = { name: 'idle' }
const signedOut: Step = { name: 'idle', note: 'Your session ended. Join again to buy.' }
const ended: Step = { name: 'stopped', why: 'The drop has ended.' }
const soldOutForNow = 'Sold out for now. A hold that runs out goes back on sale, so you can try again.'
const soldOutInLine = 'Sold out for now. A packet whose hold runs out goes to the next in line, so stay on this page.'
const ranOut = 'Your hold ran out before it was paid.'
const over = new Set(['ended', 'settled'])

const working = (doing: string): Step => ({ name: 'working', doing })

const stopped = (why: string): Step => ({ name: 'stopped', why })

const canJoin = (drop: DemoDrop) => (drop.room ? drop.status === 'open' || drop.status === 'selling' : drop.status === 'scheduled' || drop.status === 'selling')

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
  return stopped(reservation.status === 'expired' ? ranOut : 'You let your hold go.')
}

function afterChallenge(answer: Exclude<Challenge, { outcome: 'issued' }>, drop: DemoDrop): Step {
  switch (answer.outcome) {
    case 'closed':
      return drop.status === 'scheduled' ? { name: 'idle', note: 'The waiting room is not open yet.' } : ended
    case 'signed_out':
      return signedOut
    case 'rate_limited':
    case 'busy':
      return waiting(answer, idle)
  }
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
      return { name: 'idle', note: 'The waiting room is not open yet.' }
    case 'ended':
      return ended
    case 'rate_limited':
    case 'busy':
      return waiting(answer, idle)
    case 'signed_out':
      return signedOut
  }
}

function afterLine(answer: StatusAnswer | SignedOut, { ticket, solvedMs }: Ticket): { next?: Step; retryMs?: number } {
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
      if (answer.final) return { next: stopped('Sold out before your turn came.') }
      return { next: { name: 'in_line', ticket, solvedMs, ahead: answer.ahead, note: soldOutInLine }, retryMs: answer.retryAfterMs }
    case 'refused':
      return { next: stopped('The line did not accept your ticket.') }
    case 'ended':
      return { next: ended }
    case 'signed_out':
      return { next: signedOut }
  }
}

function afterPurchase(answer: PurchaseAnswer | SignedOut, from: Buying): Step {
  switch (answer.outcome) {
    case 'held':
    case 'replay':
    case 'already_reserved':
      return fromReservation(answer.reservation)
    case 'queued':
      return { name: 'queued', requestId: answer.requestId, from }
    case 'sold_out':
      return answer.final ? stopped('Sold out.') : { ...from, note: soldOutForNow }
    case 'ended':
      return ended
    case 'not_started':
      return { ...from, note: 'Selling has not started yet.' }
    case 'not_admitted':
      return stopped('This drop sells only to buyers let in from the line, and your turn is not valid any more.')
    case 'rate_limited':
    case 'busy':
      return waiting(answer, from)
    case 'signed_out':
      return signedOut
  }
}

function afterPayment(answer: PayAnswer | SignedOut, holding: Holding): Step {
  switch (answer.outcome) {
    case 'confirmed':
      return { name: 'paid', reservation: answer.reservation }
    case 'payment_failed':
      return { ...holding, note: 'The payment failed. You can try again while the hold lasts.' }
    case 'in_progress':
      return { ...holding, note: 'The payment is still going through. Press Pay again in a moment.' }
    case 'too_late':
      return stopped('Your hold ran out before the payment went through.')
    case 'busy':
      return waiting(answer, holding)
    case 'signed_out':
      return signedOut
  }
}

function afterCancel(answer: CancelAnswer | SignedOut, holding: Holding): Step {
  if (answer.outcome === 'signed_out') return signedOut
  if (answer.outcome === 'busy') return waiting(answer, holding)
  return fromReservation(answer.reservation)
}

export function Buyer({ drop, now }: { drop: DemoDrop; now: number | undefined }) {
  const [step, setStep] = useState<Step>(idle)
  const purchaseKey = useRef<string>(undefined)
  const paymentKey = useRef<string>(undefined)
  const shown = useRef(true)
  const solver = useRef<Worker>(undefined)

  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
      solver.current?.terminate()
    }
  }, [])

  const gone = () => !shown.current

  const show = (next: Step) => {
    if (!gone()) setStep(next)
  }

  const failed = () => {
    show(stopped('Something went wrong on the way to the shop. Reload the page and try again.'))
  }

  const enterLine = async () => {
    show(working('Proving this is a browser, not a script.'))
    const issued = await takeChallenge(drop.id)
    if (gone()) return
    if (issued.outcome !== 'issued') {
      show(afterChallenge(issued, drop))
      return
    }
    const worker = aSolver()
    solver.current = worker
    try {
      const { solution, ms } = await solvedIn(worker, { challenge: issued.challenge.challenge, difficulty: issued.challenge.difficulty })
      if (gone()) return
      show(afterJoin(await joinLine(drop.id, issued.challenge.challenge, solution), ms))
    } finally {
      worker.terminate()
      solver.current = undefined
    }
  }

  const join = async () => {
    show(working('Making you an anonymous account.'))
    const joined = await joinAsBuyer()
    if (joined.outcome !== 'joined') {
      show(waiting(joined, idle, 'This address has made as many accounts as it may for now.'))
      return
    }
    if (gone()) return
    if (drop.room) await enterLine()
    else show({ name: 'ready' })
  }

  const purchase = async (from: Buying) => {
    purchaseKey.current ??= crypto.randomUUID()
    show(working('Buying.'))
    show(afterPurchase(await buy(drop.id, purchaseKey.current, from.name === 'admitted' ? from.admission : undefined), from))
  }

  const payFor = async (holding: Holding) => {
    paymentKey.current ??= crypto.randomUUID()
    show(working('Paying.'))
    const answer = await pay(holding.reservation.id, paymentKey.current)
    if (answer.outcome === 'payment_failed') paymentKey.current = undefined
    show(afterPayment(answer, holding))
  }

  const letGo = async (holding: Holding) => {
    show(working('Letting it go.'))
    show(afterCancel(await cancel(holding.reservation.id), holding))
  }

  const line = step.name === 'in_line' || step.name === 'admitted' ? step : undefined
  useEffect(() => {
    if (!line) return undefined
    let left = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      const { next, retryMs } = afterLine(await checkLine(drop.id, line.ticket), line)
      if (left) return
      if (next) setStep(next)
      if (retryMs !== undefined) timer = setTimeout(polled, Math.max(shortestPollMs, retryMs))
    }
    const polled = () => {
      poll().catch(() => {
        if (!left) failed()
      })
    }
    timer = setTimeout(polled, 0)
    return () => {
      left = true
      clearTimeout(timer)
    }
  }, [line?.ticket])

  const queued = step.name === 'queued' ? step : undefined
  useEffect(() => {
    if (!queued) return undefined
    let left = false
    const timer = setTimeout(() => {
      checkPurchase(queued.requestId).then(
        (answer) => {
          if (!left) setStep(afterPurchase(answer, queued.from))
        },
        () => {
          if (!left) failed()
        },
      )
    }, shortestPollMs)
    return () => {
      left = true
      clearTimeout(timer)
    }
  }, [queued])

  const actions: Actions = {
    join: () => void join().catch(failed),
    purchase: (from) => void purchase(from).catch(failed),
    pay: (holding) => void payFor(holding).catch(failed),
    letGo: (holding) => void letGo(holding).catch(failed),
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

function IdleStep({ note, drop, join }: { note: string | undefined; drop: DemoDrop; join: () => void }) {
  if (!canJoin(drop))
    return <p className="muted">{drop.room && drop.status === 'scheduled' ? 'The waiting room opens in a moment.' : 'Buying opens with the next drop.'}</p>
  return (
    <>
      {note && <p role="status">{note}</p>}
      <button type="button" onClick={join}>
        Join as a buyer
      </button>
      <p className="muted">An anonymous account, made for this browser and kept for a day.</p>
    </>
  )
}

function BuyButton({ from, purchase }: { from: Buying; purchase: (from: Buying) => void }) {
  return (
    <button
      type="button"
      onClick={() => {
        purchase(from)
      }}
    >
      Buy a packet
    </button>
  )
}

function ReadyStep({ step, drop, now, purchase }: { step: Ready; drop: DemoDrop; now: number | undefined; purchase: (from: Buying) => void }) {
  if (over.has(drop.status)) return <p role="status">The drop has ended.</p>
  if (drop.status === 'sold_out')
    return (
      <>
        <p role="status">{soldOutForNow}</p>
        <BuyButton from={step} purchase={purchase} />
      </>
    )
  if (drop.status !== 'selling')
    return <LineOf line={{ state: 'You can buy once selling starts.', timer: timerOf('Selling starts in', secondsLeft(Date.parse(drop.startsAt), now)) }} />
  return (
    <>
      {step.note && <p role="status">{step.note}</p>}
      <BuyButton from={step} purchase={purchase} />
    </>
  )
}

function BuyerStep({ step, drop, now, actions }: { step: Step; drop: DemoDrop; now: number | undefined; actions: Actions }) {
  switch (step.name) {
    case 'idle':
      return <IdleStep note={step.note} drop={drop} join={actions.join} />
    case 'working':
      return <p role="status">{step.doing}</p>
    case 'ready':
      return <ReadyStep step={step} drop={drop} now={now} purchase={actions.purchase} />
    case 'in_line':
      return (
        <>
          <LineOf line={{ state: 'You are in the line.', timer: step.ahead === undefined ? undefined : `${count(step.ahead)} ahead of you.` }} />
          {step.note && <p role="status">{step.note}</p>}
          <p className="muted">Your browser proved itself in {(step.solvedMs / 1000).toFixed(1)} s.</p>
        </>
      )
    case 'admitted':
      return (
        <>
          {step.note && <p role="status">{step.note}</p>}
          <LineOf line={{ state: 'It is your turn.', timer: timerOf('Buy within', secondsLeft(step.until, now)) }} />
          <BuyButton from={step} purchase={actions.purchase} />
        </>
      )
    case 'queued':
      return <p role="status">Your request is in the queue.</p>
    case 'holding':
      if (holdIsOver(step.reservation, drop, now)) return <p role="status">{ranOut}</p>
      return (
        <>
          <LineOf
            line={{ state: step.note ?? 'A packet is held for you.', timer: timerOf('Pay within', secondsLeft(Date.parse(step.reservation.expiresAt), now)) }}
          />
          <button
            type="button"
            onClick={() => {
              actions.pay(step)
            }}
          >
            Pay
          </button>{' '}
          <button
            type="button"
            className="quiet"
            onClick={() => {
              actions.letGo(step)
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
