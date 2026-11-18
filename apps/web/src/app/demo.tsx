'use client'

import type { Approach, DemoCurrent, DemoDrop, DemoLive, DemoStartAnswer, DemoVerdict } from '@szechuan/contracts'
import { useEffect, useState, useTransition } from 'react'
import { type DemoView, isApproach, viewOf } from '../demo-view.ts'
import { startDrop } from './actions.ts'

type Refusal = Exclude<DemoStartAnswer, { outcome: 'started' }>

const approachNotes: Record<Approach, string> = {
  naive: 'Reads the stock, then writes it back, with no lock. It is here to oversell.',
  update: 'One conditional UPDATE takes a unit, so the row is locked for a single statement.',
  for_update: 'Locks the stock row with SELECT ... FOR UPDATE, then takes a unit.',
  optimistic: 'Reads a version, writes only if nobody changed it, and retries if someone did.',
  redis: 'A Lua script takes a unit in Redis, and Postgres records the order.',
  queue: 'Requests queue up, and one consumer decides them in order.',
}

const approachesInOrder = Object.keys(approachNotes).filter(isApproach)

const count = (value: number) => value.toLocaleString('en-US')

const secondsLeft = (until: number, now: number | undefined) => (now === undefined ? undefined : Math.max(0, Math.ceil((until - now) / 1000)))

const clock = (seconds: number) => `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`

function useLiveView(initial: DemoView): DemoView {
  const [view, setView] = useState(initial)
  useEffect(() => {
    const source = new EventSource('/api/live')
    source.onmessage = (event: MessageEvent<string>) => {
      setView(viewOf(JSON.parse(event.data)) ?? { state: 'unavailable' })
    }
    return () => {
      source.close()
    }
  }, [])
  return view
}

function useNow(): number | undefined {
  const [now, setNow] = useState<number>()
  useEffect(() => {
    setNow(Date.now())
    const timer = setInterval(() => {
      setNow(Date.now())
    }, 1000)
    return () => {
      clearInterval(timer)
    }
  }, [])
  return now
}

export function Demo({ initial }: { initial: DemoView }) {
  const view = useLiveView(initial)
  const now = useNow()
  if (view.state === 'unavailable') return <p role="status">The demo cannot be reached right now. This page keeps trying on its own.</p>
  const current = view.state === 'drop' ? view.current : undefined
  return (
    <>
      {current ? <DropReport current={current} now={now} /> : <p>No drop has run yet. Start the first one.</p>}
      {(!current || current.drop.status === 'settled') && <StartForm now={now} />}
    </>
  )
}

function DropReport({ current: { drop, live, verdict }, now }: { current: DemoCurrent; now: number | undefined }) {
  return (
    <section aria-labelledby="drop">
      <h2 id="drop">
        Drop {drop.id}: <code>{drop.approach}</code>, {drop.room ? 'with the waiting room' : 'no waiting room'}
      </h2>
      <p role="status">{statusLine(drop, now)}</p>
      {live ? <Numbers live={live} stock={drop.stock} /> : <p className="muted">The first numbers arrive within a second.</p>}
      {drop.status === 'settled' && <Verdict verdict={verdict} />}
    </section>
  )
}

function statusLine(drop: DemoDrop, now: number | undefined): string {
  const startsIn = secondsLeft(Date.parse(drop.startsAt), now)
  const endsIn = secondsLeft(Date.parse(drop.endsAt), now)
  switch (drop.status) {
    case 'scheduled':
      return startsIn === undefined ? 'Selling starts soon.' : `Selling starts in ${clock(startsIn)}.`
    case 'open':
      return startsIn === undefined ? 'The waiting room is open.' : `The waiting room is open. Selling starts in ${clock(startsIn)}.`
    case 'selling':
      return endsIn === undefined ? 'Selling.' : `Selling. The drop ends in ${clock(endsIn)}.`
    case 'sold_out':
      return 'Sold out. Holds that go unpaid come back for sale.'
    case 'ended':
      return 'Ended. Waiting for the last holds to be paid or to run out.'
    case 'settled':
      return 'Settled.'
  }
}

function Numbers({ live, stock }: { live: DemoLive; stock: number }) {
  return (
    <dl>
      <div className={live.oversold > 0 ? 'oversold' : undefined}>
        <dt>Oversold</dt>
        <dd>{count(live.oversold)}</dd>
      </div>
      <div>
        <dt>Sold</dt>
        <dd>
          {count(live.confirmed)} <span className="muted">of {count(stock)}</span>
        </dd>
      </div>
      <div>
        <dt>Held, not paid yet</dt>
        <dd>{count(live.held)}</dd>
      </div>
      <div>
        <dt>Can still sell</dt>
        <dd>{count(live.sellable)}</dd>
      </div>
      {live.line && (
        <>
          <div>
            <dt>Waiting in line</dt>
            <dd>{count(live.line.waiting)}</dd>
          </div>
          <div>
            <dt>Let in</dt>
            <dd>{count(live.line.admitted)}</dd>
          </div>
        </>
      )}
    </dl>
  )
}

function Verdict({ verdict }: { verdict: DemoVerdict }) {
  if (verdict.state === 'pending') return <p>Not checked yet. The check runs after the drop settles.</p>
  if (verdict.violations.length === 0) return <p>Checked: nothing oversold, no stock lost, and every purchase a buyer was told about exists.</p>
  return (
    <>
      <p>Checked: {count(verdict.violations.length)} broken rules.</p>
      <ul>
        {verdict.violations.map(({ invariant, message }, index) => (
          <li key={index}>
            <code>{invariant}</code> {message}
          </li>
        ))}
      </ul>
    </>
  )
}

function refusalLine(refusal: Refusal, waitLeft: number | undefined): string {
  const when = waitLeft === undefined || waitLeft === 0 ? 'now' : `in ${clock(waitLeft)}`
  switch (refusal.outcome) {
    case 'running':
      return 'Another drop started first, and it is the one above.'
    case 'cooling_down':
      return `A drop can start every 10 minutes. The next one can start ${when}.`
    case 'rate_limited':
      return `Too many starts from this address. It can start another ${when}.`
    case 'busy':
      return `The demo is busy. Try again ${when}.`
  }
}

function StartForm({ now }: { now: number | undefined }) {
  const [approach, setApproach] = useState<Approach>('update')
  const [room, setRoom] = useState(false)
  const [refused, setRefused] = useState<{ refusal: Refusal; at: number }>()
  const [starting, startTransition] = useTransition()
  const waitLeft = refused && 'retryAfterMs' in refused.refusal ? secondsLeft(refused.at + refused.refusal.retryAfterMs, now) : undefined
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        startTransition(async () => {
          const answer = await startDrop({ approach, room })
          setRefused(answer.outcome === 'started' ? undefined : { refusal: answer, at: Date.now() })
        })
      }}
    >
      <fieldset>
        <legend>How the stock is taken</legend>
        {approachesInOrder.map((name) => (
          <label key={name} className="choice">
            <input
              type="radio"
              name="approach"
              value={name}
              checked={approach === name}
              onChange={() => {
                setApproach(name)
              }}
            />
            <span>
              <code>{name}</code> <span className="muted">{approachNotes[name]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="choice">
        <input
          type="checkbox"
          checked={room}
          onChange={(event) => {
            setRoom(event.target.checked)
          }}
        />
        <span>Put buyers through the waiting room first</span>
      </label>
      <button type="submit" disabled={starting || (waitLeft !== undefined && waitLeft > 0)}>
        {starting ? 'Starting' : 'Start a drop'}
      </button>
      {refused && <p role="status">{refusalLine(refused.refusal, waitLeft)}</p>}
    </form>
  )
}
