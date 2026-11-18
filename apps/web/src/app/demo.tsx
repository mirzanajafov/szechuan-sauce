'use client'

import { type Approach, approaches, type DemoCurrent, type DemoDrop, type DemoLive, type DemoStartAnswer, type DemoVerdict } from '@szechuan/contracts'
import { useEffect, useState, useTransition } from 'react'
import { type DemoView, viewOf } from '../demo-view.ts'
import { startDrop } from './actions.ts'

type Refusal = Exclude<DemoStartAnswer, { outcome: 'started' }>

interface Line {
  state: string
  timer?: string | undefined
}

const approachNotes: Record<Approach, string> = {
  naive: 'Reads the stock, then writes it back, with no lock. It is here to oversell.',
  update: 'One conditional UPDATE takes a unit, so the row is locked for a single statement.',
  for_update: 'Locks the stock row with SELECT ... FOR UPDATE, then takes a unit.',
  optimistic: 'Reads a version, writes only if nobody changed it, and retries if someone did.',
  redis: 'A Lua script takes a unit in Redis, and Postgres records the order.',
  queue: 'Requests queue up, and one consumer decides them in order.',
}

const longestReconnectWaitMs = 30_000

const count = (value: number) => value.toLocaleString('en-US')

const secondsLeft = (until: number, now: number | undefined) => (now === undefined ? undefined : Math.max(0, Math.ceil((until - now) / 1000)))

const clock = (seconds: number) => `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`

const timerOf = (text: string, seconds: number | undefined) => (seconds === undefined ? undefined : `${text} ${clock(seconds)}.`)

function useLiveView(initial: DemoView): { view: DemoView; connected: boolean } {
  const [view, setView] = useState(initial)
  const [connected, setConnected] = useState(true)
  useEffect(() => {
    let source: EventSource | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let failures = 0
    const open = () => {
      const opened = new EventSource('/api/live')
      source = opened
      opened.onmessage = (event: MessageEvent<string>) => {
        failures = 0
        setConnected(true)
        setView(viewOf(JSON.parse(event.data)) ?? { state: 'unavailable' })
      }
      opened.onerror = () => {
        setConnected(false)
        if (opened.readyState !== EventSource.CLOSED) return
        retry = setTimeout(open, Math.min(longestReconnectWaitMs, 1000 * 2 ** failures))
        failures += 1
      }
    }
    open()
    return () => {
      source?.close()
      clearTimeout(retry)
    }
  }, [])
  return { view, connected }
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

function LineOf({ line }: { line: Line }) {
  return (
    <p>
      <span role="status">{line.state}</span>
      {line.timer && <> {line.timer}</>}
    </p>
  )
}

export function Demo({ initial }: { initial: DemoView }) {
  const { view, connected } = useLiveView(initial)
  const now = useNow()
  const current = view.state === 'drop' ? view.current : undefined
  return (
    <>
      {!connected && <p role="status">Reconnecting to the live numbers.</p>}
      {view.state === 'unavailable' && <p role="status">The shop cannot be reached right now. This page keeps trying on its own.</p>}
      {view.state === 'none' && <p>No drop has run yet. Start the first one.</p>}
      {current && <DropReport current={current} now={now} />}
      {(view.state === 'none' || current?.drop.status === 'settled') && <StartForm now={now} />}
    </>
  )
}

function DropReport({ current: { drop, live, verdict }, now }: { current: DemoCurrent; now: number | undefined }) {
  return (
    <section aria-labelledby="drop">
      <h2 id="drop">
        Drop {drop.id}: <code>{drop.approach}</code>, {drop.room ? 'with the waiting room' : 'no waiting room'}
      </h2>
      <LineOf line={statusOf(drop, now)} />
      {live ? <Numbers live={live} drop={drop} /> : <p className="muted">The first numbers arrive within a second.</p>}
      {drop.status === 'settled' && <Verdict verdict={verdict} />}
    </section>
  )
}

function statusOf(drop: DemoDrop, now: number | undefined): Line {
  const startsIn = secondsLeft(Date.parse(drop.startsAt), now)
  switch (drop.status) {
    case 'scheduled':
      return { state: 'Scheduled.', timer: timerOf('Selling starts in', startsIn) }
    case 'open':
      return { state: 'The waiting room is open.', timer: timerOf('Selling starts in', startsIn) }
    case 'selling':
      return { state: 'Selling.', timer: timerOf('The drop ends in', secondsLeft(Date.parse(drop.endsAt), now)) }
    case 'sold_out':
      return { state: 'Sold out. Holds that go unpaid come back for sale.' }
    case 'ended':
      return { state: 'Ended. Waiting for the last holds to be paid or to run out.' }
    case 'settled':
      return { state: 'Settled.' }
  }
}

function Numbers({ live, drop }: { live: DemoLive; drop: DemoDrop }) {
  return (
    <dl>
      <div className={live.oversold > 0 ? 'oversold' : undefined}>
        <dt>Oversold</dt>
        <dd>{count(live.oversold)}</dd>
      </div>
      <div>
        <dt>Sold</dt>
        <dd>
          {count(live.confirmed)} <span className="muted">of {count(drop.stock)}</span>
        </dd>
      </div>
      <div>
        <dt>Held, not paid yet</dt>
        <dd>{count(live.held)}</dd>
      </div>
      <div>
        <dt>Can still sell</dt>
        <dd>{count(live.sellable)}</dd>
        {drop.approach === 'naive' && live.sellable > 0 && <dd className="muted note">what naive&apos;s counter believes</dd>}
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
  if (verdict.state === 'pending') return <p>The check has not reported on this drop yet.</p>
  const broken = verdict.violations.length
  if (broken === 0) return <p>Checked: nothing oversold, no stock lost, and every purchase the crowd was told about exists.</p>
  return (
    <>
      <p>
        Checked: {count(broken)} broken {broken === 1 ? 'rule' : 'rules'}.
      </p>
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

function refusalOf(refusal: Refusal, waitLeft: number | undefined): Line {
  const timer = waitLeft === undefined || waitLeft === 0 ? undefined : timerOf('Try again in', waitLeft)
  switch (refusal.outcome) {
    case 'running':
      return { state: 'Another drop started first, and it is the one above.' }
    case 'cooling_down':
      return { state: 'A drop can start every 10 minutes.', timer }
    case 'rate_limited':
      return { state: 'Too many starts from this address.', timer }
    case 'busy':
      return { state: 'The demo is busy.', timer }
  }
}

function StartForm({ now }: { now: number | undefined }) {
  const [approach, setApproach] = useState<Approach>('update')
  const [room, setRoom] = useState(false)
  const [refused, setRefused] = useState<{ refusal: Refusal; at: number }>()
  const [failed, setFailed] = useState(false)
  const [starting, startTransition] = useTransition()
  const waitLeft = refused && 'retryAfterMs' in refused.refusal ? secondsLeft(refused.at + refused.refusal.retryAfterMs, now) : undefined
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        startTransition(async () => {
          try {
            const answer = await startDrop({ approach, room })
            setFailed(false)
            setRefused(answer.outcome === 'started' ? undefined : { refusal: answer, at: Date.now() })
          } catch {
            setRefused(undefined)
            setFailed(true)
          }
        })
      }}
    >
      <fieldset>
        <legend>How the stock is taken</legend>
        {approaches.map((name) => (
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
      {refused && <LineOf line={refusalOf(refused.refusal, waitLeft)} />}
      {failed && <p role="status">The drop could not be started. Reload the page and try again.</p>}
    </form>
  )
}
