'use client'

import {
  type Approach,
  approaches,
  type DemoCrowd,
  type DemoCurrent,
  type DemoDrop,
  type DemoLive,
  type DemoStartAnswer,
  type DemoTold,
  type DemoVerdict,
  type DropStatus,
} from '@szechuan/contracts'
import Link from 'next/link'
import { useEffect, useState, useTransition } from 'react'
import { type DemoView, shownCrowd, shownStatus, viewOf } from '../demo-view.ts'
import { startDrop } from './actions.ts'
import { Buyer } from './buyer.tsx'
import { count, type Line, LineOf, secondsLeft, timerOf } from './status-line.tsx'

type Refusal = Exclude<DemoStartAnswer, { outcome: 'started' }>

const approachNotes: Record<Approach, string> = {
  naive: 'Reads the stock, then writes it back, with no lock. It is here to oversell.',
  update: 'One conditional UPDATE takes a unit, so the row is locked for a single statement.',
  for_update: 'Locks the stock row with SELECT ... FOR UPDATE, then takes a unit.',
  optimistic: 'Reads a version, writes only if nobody changed it, and retries if someone did.',
  redis: 'A Lua script takes a unit in Redis, and Postgres records the order.',
  queue: 'Requests queue up, and one consumer decides them in order.',
}

const longestReconnectWaitMs = 30_000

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
      {current && <Buyer key={current.drop.id} drop={current.drop} now={now} />}
      {(view.state === 'none' || current?.drop.status === 'settled') && <StartForm now={now} />}
    </>
  )
}

function DropReport({ current, now }: { current: DemoCurrent; now: number | undefined }) {
  const { drop, live, verdict } = current
  const status = shownStatus(current)
  const crowd = shownCrowd(current)
  return (
    <section aria-labelledby="drop">
      <h2 id="drop">
        Drop {drop.id}: <code>{drop.approach}</code>, {drop.room ? 'with the waiting room' : 'no waiting room'}
      </h2>
      <LineOf line={statusOf(drop, status, now)} />
      {live ? <Numbers live={live} drop={drop} /> : <p className="muted">The first numbers arrive within a second.</p>}
      {drop.room && live?.line === null && (
        <p className="muted">The line&apos;s counts are not kept for this drop. They stay in memory for a day after it settles, and a restart loses them.</p>
      )}
      {crowd && <CrowdNumbers crowd={crowd} />}
      {status === 'settled' && <Verdict verdict={verdict} approach={drop.approach} />}
    </section>
  )
}

function statusOf(drop: DemoDrop, status: DropStatus, now: number | undefined): Line {
  const startsIn = secondsLeft(Date.parse(drop.startsAt), now)
  switch (status) {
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

function CrowdNumbers({ crowd }: { crowd: DemoCrowd }) {
  return (
    <>
      <dl>
        <div>
          <dt>Crowd sent</dt>
          <dd>{count(crowd.buyers)}</dd>
        </div>
        <div>
          <dt>Press to hold p99, crowd</dt>
          <dd>{crowd.holdP99Ms === null ? '—' : `${count(Math.round(crowd.holdP99Ms))} ms`}</dd>
        </div>
        <div>
          <dt>Earlier arrival lost, crowd so far</dt>
          <dd>{crowd.earlierLoserShare === null ? '—' : `${String(Math.round(crowd.earlierLoserShare * 100))}%`}</dd>
        </div>
      </dl>
      <p className="muted">
        These come from the simulated crowd, which runs on a CPU quota on a shared server, so they show how the drop behaves, not what it measures. Press to
        hold p99 is, over the crowd&apos;s presses that got a hold, the time from when the press was due to the hold, the wait for a queue&apos;s decision
        included. Earlier arrival lost is, of the crowd&apos;s buyers who have heard a hold so far, the share who arrived after one of its buyers who has heard
        a final no, with everyone who came before the start counted as arriving at it. The measured numbers are on <Link href="/results">the results page</Link>
        .
      </p>
    </>
  )
}

const coverage: Record<DemoTold, string> = {
  checked: 'It covers the end state and every purchase the crowd was told about.',
  'none sent': 'The crowd sent no buyers to this drop, so it covers the end state only.',
  unknown: 'The crowd restarted during this drop and lost what its buyers were told, so it covers the end state only.',
}

function CheckedVerdict({ verdict }: { verdict: Extract<DemoVerdict, { state: 'checked' }> }) {
  const broken = verdict.violations.length
  if (broken === 0) return <p>Checked: nothing oversold and no stock lost. {coverage[verdict.told]}</p>
  return (
    <>
      <p>
        Checked: {count(broken)} broken {broken === 1 ? 'rule' : 'rules'}. {coverage[verdict.told]}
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

function Verdict({ verdict, approach }: { verdict: DemoVerdict; approach: Approach }) {
  if (verdict.state === 'pending') return <p>The check has not reported on this drop yet.</p>
  if (verdict.state === 'missing')
    return <p>No verdict is kept for this drop. A verdict stays in memory for a day, and a restart or a check that didn&apos;t finish leaves none.</p>
  if (verdict.state === 'unchecked') return <p>The check could not run on this drop: {verdict.reason}.</p>
  return (
    <>
      <CheckedVerdict verdict={verdict} />
      {approach === 'naive' && (
        <p className="muted">
          Under naive the check always finds the broken counter (I2). The oversell itself shows in the live numbers while it lasts, and can be gone by the
          settle once the extra holds expire.
        </p>
      )}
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
