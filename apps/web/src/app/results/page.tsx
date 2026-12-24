import { approaches } from '@szechuan/contracts'
import type { Metadata } from 'next'
import Link from 'next/link'
import type { ReactNode } from 'react'
import { realPercentileFrom } from '../../pow-samples.ts'
import {
  baselineOf,
  type Cell,
  type CellName,
  capacitiesOf,
  cellsOf,
  commitOf,
  type EarlierCommit,
  earlierCommitsOf,
  expiryCellsOf,
  faultFreeIn,
  faultKindsOf,
  type FixedBug,
  floorsOf,
  type HoldsAgainstPrediction,
  type HoldsPrediction,
  holdsAgainst,
  inEpoch,
  ladderOf,
  type PhoneCost,
  phoneCostsOf,
  type RerunFix,
  sameSetupIn,
  scriptCostOf,
  scriptRunsOf,
  seriesSetupOf,
  sessionName,
  sessionsAt,
  setupKeyOf,
  setupsBeforeFixes,
  soldOutBeforeTheFault,
  type Spread,
  spreadOf,
  sweepSetupOf,
  unsoldOf,
  validityOf,
} from '../../results.ts'
import {
  type AnchorMeasure,
  type AnchorMove,
  committedResults,
  type Conditions,
  type E5Run,
  type Fault,
  type LineOrder,
  type Session,
  type Stop,
} from '../../server/results-files.ts'

export const dynamic = 'force-static'

export const metadata: Metadata = {
  title: 'Szechuan results',
  description: 'What the lab measured: six ways of taking stock from a burst of buyers, naive among them, with the checker run after every drop.',
}

const faultNames: Record<Fault, string> = {
  'api-killed': 'an API instance killed',
  'worker-killed': 'the worker killed',
  'postgres-slowed': 'Postgres slowed by 5 ms each way',
  'redis-restarted': 'Redis restarted',
  'redis-killed': 'Redis killed',
  'redis-tail-lost': 'Redis killed and its last writes cut',
  'redis-wiped': 'Redis wiped',
}

const measureNames: Record<AnchorMeasure, string> = {
  timeToSellOutMs: 'time to sell out',
  winnersPurchaseP50Ms: 'hold p50',
}

const lineOrderNames: Record<LineOrder, string> = {
  lottery: 'a lottery',
  arrival: 'first come',
}

const redisCountedTwice =
  "For a redis drop the room counted a purchase in flight twice, as a slot claimed in Redis and as an admission not yet used, so it held the last few units back until the burst's claims had drained, about 4.8 seconds in."

const finalTooEarly =
  'The room told buyers the sold out was final while units could still come back, so when one came back it offered it only to people who had stopped asking.'

const limitsBeforeTheClock =
  "The API counted each purchase against the limits before it read the clock, so a press sent up to about 180 ms before the start could be checked after it and get a unit. People pressing early, and the bots hammering the purchase API, took the first race that way, while the fleet's buying accounts press from the start."

const roomRerunFixes: RerunFix[] = [
  { fix: '#128', commit: '93fc10f', note: finalTooEarly },
  { fix: '#135', commit: '93fc10f', note: redisCountedTwice },
]

const fleetRerunFixes: RerunFix[] = [
  { fix: '#128', commit: '93fc10f', note: finalTooEarly },
  { fix: '#133', commit: '93fc10f', note: limitsBeforeTheClock },
]

const rerunCommit = '31acbca'

const redisFaults: Fault[] = ['redis-restarted', 'redis-killed', 'redis-tail-lost', 'redis-wiped']

const roomFaultFixes: FixedBug[] = [
  {
    fix: '#128',
    commit: '93fc10f',
    cells: ['update api-killed room no limits'],
    note: finalTooEarly,
  },
  {
    fix: '#135',
    commit: '93fc10f',
    cells: redisFaults.map((fault): CellName => `redis ${fault} room no limits`),
    note: `${redisCountedTwice} That kept these drops selling when the faults landed.`,
  },
]

const scriptSolvers = (run: E5Run): [string, number][] => [
  ['openssl on one P-core with the SHA extensions, the script', run.opensslPCore],
  ['openssl on one P-core without them', run.opensslPCoreWithoutSha],
  ['openssl on one E-core', run.opensslECore],
  ["Node's createHash on one vCPU", run.nodeOneVcpu],
]

const phoneSolver = (model: string, { scaledFrom }: PhoneCost) => (scaledFrom === undefined ? model : `${model}, scaled from ${String(scaledFrom)} bits`)

const oldFloorBefore = '2026-11-06'

const fastFlushAgainBy = '2026-12-10'

const earlyPressPrediction: HoldsPrediction[] = [
  { addresses: 20, lowPercent: 6, highPercent: 8 },
  { addresses: 1000, lowPercent: 20, highPercent: 40 },
]

const decimals = (value: number, digits: number) => value.toLocaleString('en-US', { maximumFractionDigits: digits })
const ms = (value: number) => decimals(value, value < 10 ? 1 : 0)
const seconds = (value: number) => decimals(value / 1000, 1)
const share = (value: number) => decimals(value * 100, 1)
const plain = (value: number) => decimals(value, 0)
const short = (commit: string) => commit.slice(0, 7)
const fileOf = ({ date, name }: { date: string; name: string }) => `${date}/${name}`
const commitsOf = (runs: readonly { commit: string }[]) => [...new Set(runs.map(({ commit }) => short(commit)))].join(', ')
const order = (cell: Cell) => approaches.indexOf(cell.approach)
const listOf = (last: 'and' | 'or', items: readonly string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1) ?? ''}`
const yesNo = (value: boolean | undefined) => (value === undefined ? '—' : value ? 'yes' : 'no')

function stopText(name: string, stop: Stop): string {
  if ('moves' in stop) {
    const change = ({ measure, percent }: AnchorMove) => `${measureNames[measure]} ${percent < 0 ? 'fell' : 'rose'} ${decimals(Math.abs(percent), 1)}%`
    const [from, ...others] = new Set(stop.moves.map((move) => move.from))
    const moves =
      from !== undefined && others.length === 0
        ? `${stop.moves.map(change).join(' and its ')} from ${from}`
        : stop.moves.map((move) => `${change(move)} from ${move.from}`).join(' and its ')
    return `${sessionName(name)} was sent back: its ${stop.by}'s ${moves}.`
  }
  if ('unusable' in stop) return `${sessionName(name)} was sent back: its ${stop.by} couldn't be used, since ${stop.unusable}.`
  return `${sessionName(name)} stopped: ${stop.reason}.`
}

function rangeText({ min, max }: Spread, format: (value: number) => string): string | undefined {
  return format(min) === format(max) ? undefined : `${format(min)} to ${format(max)}`
}

function spreadText(spread: Spread | undefined, format: (value: number) => string): string {
  if (spread === undefined) return 'not measured'
  const range = rangeText(spread, format)
  return range === undefined ? format(spread.median) : `${format(spread.median)} (${range})`
}

function heldText({ addresses, holds, under, over }: HoldsAgainstPrediction): string {
  const misses = [...(under ? ['the lowest run under what I expected'] : []), ...(over ? ['the highest run over what I expected'] : [])]
  const came = `With ${plain(addresses)} addresses the fleet's share of the holds came out at ${rangeText(holds, share) ?? share(holds.median)}%`
  return misses.length === 0 ? `${came}.` : `${came}, ${misses.join(' and ')}.`
}

function Measured({ spread, format }: { spread: Spread | undefined; format: (value: number) => string }) {
  if (spread === undefined) return <>—</>
  const range = rangeText(spread, format)
  return (
    <>
      {format(spread.median)}
      {range !== undefined && <small>{range}</small>}
    </>
  )
}

function SoldOut({ cell }: { cell: Cell | undefined }) {
  if (cell === undefined) return <>—</>
  if (cell.neverSoldOut === cell.runs) return <>never</>
  return (
    <>
      <Measured spread={cell.soldOutMs} format={ms} />
      {cell.neverSoldOut > 0 && <small>never in {cell.neverSoldOut}</small>}
    </>
  )
}

function BeforeAFix({ before, cell }: { before: ReadonlyMap<string, FixedBug>; cell: Cell }) {
  const fixed = before.get(setupKeyOf(cell))
  return fixed === undefined ? null : <small>before {fixed.fix}</small>
}

function FixedBugNotes({ fixes }: { fixes: readonly FixedBug[] }) {
  return (
    <>
      {fixes.map(({ fix, commit, note }) => (
        <p className="muted" key={fix}>
          The rows marked before {fix} ran at {commit} and haven&apos;t been run again since that fix. {note}
        </p>
      ))}
    </>
  )
}

const sessionCount = (count: number) => (count === 1 ? 'session' : `${plain(count)} sessions`)

function earlierText({ commit, sessions, fixes }: EarlierCommit): string {
  const fixNames = fixes.map(({ fix }) => fix)
  const why = fixNames.length > 0 ? `ran before ${listOf('and', fixNames)}` : sessions === 1 ? 'was sent back' : 'were all sent back'
  return `The ${sessionCount(sessions)} at ${commit} ${why} and ${sessions === 1 ? 'stays' : 'stay'} in the folder.`
}

function EarlierSessions({ all, read, fixes }: { all: readonly Session[]; read: readonly Session[]; fixes: readonly RerunFix[] }) {
  const earlier = earlierCommitsOf(all, read, fixes)
  if (earlier.length === 0) return null
  return (
    <div className="muted">
      <p>
        {earlier.map(earlierText).join(' ')} This section reads the {sessionCount(read.length)} at {commitsOf(read)}.
      </p>
      {earlier
        .flatMap(({ fixes: before }) => before)
        .map(({ fix, note }) => (
          <p key={fix}>
            {fix}: {note}
          </p>
        ))}
    </div>
  )
}

function Scroll({ children }: { children: ReactNode }) {
  return <div className="scroll">{children}</div>
}

function Validity({ folder, sessions, baseline }: { folder: string; sessions: readonly Session[]; baseline?: string }) {
  const validity = validityOf(sessions, baseline)
  const traced = sessions.filter((session) => session.traced).map(({ name }) => name.replace('session-', ''))
  return (
    <div className="muted">
      <p>
        From <code>bench/results/{folder}</code> at {commitsOf(sessions)}: {validity.sessions - validity.stopped.length} of {validity.sessions} sessions stood.
        In those, {validity.used} of {validity.runs} runs were used
        {validity.probes > 0 && <>, besides {validity.probes} probe runs shown on their own</>}.
      </p>
      {validity.stopped.length > 0 && (
        <ul>
          {validity.stopped.map(({ name, stop }) => (
            <li key={name}>{stopText(name, stop)}</li>
          ))}
        </ul>
      )}
      {traced.length > 0 && (
        <p>
          {traced.length === 1 ? 'Session' : 'Sessions'} {listOf('and', traced)} ran traced: the lab sampled Postgres&apos;s backends and logged the APIs&apos;
          event-loop delay through every run. A traced session never sets the baseline the others are held to.
        </p>
      )}
      {validity.notCounted.length > 0 && (
        <details>
          <summary>{validity.notCounted.length === 1 ? "1 attempt wasn't counted" : `${String(validity.notCounted.length)} attempts weren't counted`}</summary>
          <ul>
            {validity.notCounted.map((reason, index) => (
              <li key={index}>{reason}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

function FloorsLine({ sessions }: { sessions: readonly Session[] }) {
  const floors = floorsOf(sessions)
  const fine = (value: number) => `${decimals(value, 3)} ms`
  return (
    <p className="muted">
      Floors in the sessions that stood: {spreadText(floors.fsyncPerSecond, plain)} <code>fsync</code>s a second, <code>SELECT 1</code> at{' '}
      {spreadText(floors.selectP50Ms, fine)} and the empty endpoint at {spreadText(floors.emptyEndpointP50Ms, fine)}, at p50.
    </p>
  )
}

function Approach({ cell }: { cell: Cell }) {
  return (
    <>
      <code>{cell.approach}</code>
      {cell.role === 'unsampled twin' && <small>unsampled twin</small>}
      {cell.role === 'probe' && (
        <small>
          probe, {cell.used} of {cell.runs} usable
        </small>
      )}
    </>
  )
}

function DropTable({ cells }: { cells: readonly Cell[] }) {
  const sorted = [...cells].sort((a, b) => order(a) - order(b) || a.burst - b.burst || a.role.localeCompare(b.role))
  return (
    <Scroll>
      <table>
        <thead>
          <tr>
            <th>Approach</th>
            <th>Buyers</th>
            <th>Runs</th>
            <th>Sold out, ms</th>
            <th>Hold p50, ms</th>
            <th>Hold p99, ms</th>
            <th>Sold-out answer p50, ms</th>
            <th>Errors, %</th>
            <th>Oversell</th>
            <th>Unsold</th>
            <th>Stuck</th>
            <th>Earlier lost, %</th>
            <th>Verdict</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((cell) => (
            <tr key={setupKeyOf(cell)}>
              <td>
                <Approach cell={cell} />
              </td>
              <td>{plain(cell.burst)}</td>
              <td>{cell.runs}</td>
              <td>
                <SoldOut cell={cell} />
              </td>
              <td>
                <Measured spread={cell.holdP50Ms} format={ms} />
              </td>
              <td>
                <Measured spread={cell.holdP99Ms} format={ms} />
              </td>
              <td>
                <Measured spread={cell.soldOutAnswerP50Ms} format={ms} />
              </td>
              <td>
                <Measured spread={cell.errorShare} format={share} />
              </td>
              <td>
                <Measured spread={cell.maxOversell} format={plain} />
              </td>
              <td>
                <Measured spread={cell.unsold} format={plain} />
              </td>
              <td>
                <Measured spread={cell.stuck} format={plain} />
              </td>
              <td>
                <Measured spread={cell.earlierLoserShare} format={share} />
              </td>
              <td>
                {cell.asExpected} of {cell.runs}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  )
}

function DropLines() {
  return (
    <ul className="muted">
      <li>Sold out: from the first scheduled buyer to the last unit taken.</li>
      <li>Hold p50 and p99: per request, over the requests answered with a hold, each timed from when it was scheduled to be sent to its answer.</li>
      <li>
        Sold-out answer p50: per request, over the requests answered sold out or ended, retries included, timed the same way. It is how fast the system says no,
        not how long a buyer waits for a final no, which is longer, since a buyer asks again after a sold-out answer that isn&apos;t final.
      </li>
      <li>Errors: the share of requests that failed or timed out.</li>
      <li>Oversell: the most units held or sold beyond the stock at any moment, from the checker&apos;s replay of the WAL.</li>
      <li>
        Unsold: units left when the drop ended. Stuck: units neither sold, held nor back in stock. Both count on the stock being whole, so neither applies to a
        run that oversold, and naive has neither.
      </li>
      <li>Earlier lost: of the winners, the share for whom some buyer who got nothing had arrived earlier.</li>
      <li>Verdict: runs where the checker said what the approach should get (clean, or an oversell for naive).</li>
    </ul>
  )
}

function RoomTable({ cells, without }: { cells: readonly Cell[]; without?: (cell: Cell) => Cell | undefined }) {
  const sorted = [...cells].sort((a, b) => order(a) - order(b) || (a.room?.share ?? 0) - (b.room?.share ?? 0))
  return (
    <Scroll>
      <table>
        <thead>
          <tr>
            <th>Approach</th>
            <th>Share</th>
            <th>Rate, /s</th>
            <th>Runs</th>
            <th>Let in</th>
            <th>Sold out, ms</th>
            {without && <th>No room, ms</th>}
            <th>Admission p50, s</th>
            <th>Admission p99, s</th>
            <th>Hold p50, ms</th>
            <th>Hold p99, ms</th>
            <th>Oversell</th>
            <th>Unsold</th>
            <th>Inversions, %</th>
            <th>Verdict</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((cell) => (
            <tr key={setupKeyOf(cell)}>
              <td>
                <code>{cell.approach}</code>
              </td>
              <td>{cell.room === undefined ? '—' : decimals(cell.room.share, 2)}</td>
              <td>{cell.room === undefined ? '—' : plain(cell.room.rate)}</td>
              <td>{cell.runs}</td>
              <td>
                <Measured spread={cell.room?.admitted} format={plain} />
              </td>
              <td>
                <SoldOut cell={cell} />
              </td>
              {without && (
                <td>
                  <SoldOut cell={without(cell)} />
                </td>
              )}
              <td>
                <Measured spread={cell.room?.admissionP50Ms} format={seconds} />
              </td>
              <td>
                <Measured spread={cell.room?.admissionP99Ms} format={seconds} />
              </td>
              <td>
                <Measured spread={cell.holdP50Ms} format={ms} />
              </td>
              <td>
                <Measured spread={cell.holdP99Ms} format={ms} />
              </td>
              <td>
                <Measured spread={cell.maxOversell} format={plain} />
              </td>
              <td>
                <Measured spread={cell.unsold} format={plain} />
              </td>
              <td>
                <Measured spread={cell.room?.lineInversions} format={share} />
              </td>
              <td>
                {cell.asExpected} of {cell.runs}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  )
}

function FaultedCells({ cells }: { cells: readonly Cell[] }) {
  return (
    <>
      {cells.map((cell, index) => (
        <span key={setupKeyOf(cell)}>
          {index > 0 && (index === cells.length - 1 ? ' and ' : ', ')}
          <code>{cell.approach}</code> with {cell.fault === null ? 'no fault' : faultNames[cell.fault]}
        </span>
      ))}
    </>
  )
}

function ConditionsBlock({ sessions }: { sessions: readonly Session[] }) {
  const groups = new Map<string, { conditions: Conditions; names: string[] }>()
  for (const { conditions, name, date } of sessions) {
    const key = JSON.stringify(conditions)
    const group = groups.get(key) ?? { conditions, names: [] }
    group.names.push(`${date}/${name}`)
    groups.set(key, group)
  }
  return (
    <>
      {[...groups.values()].map(({ conditions, names }) => (
        <ul key={names.join()}>
          {groups.size > 1 && <li>Sessions {names.join(', ')}:</li>}
          <li>
            {conditions.cpu}, {conditions.logicalProcessors} logical processors, {conditions.pluggedIn ? 'plugged in' : 'on battery'}, in {conditions.powerMode}{' '}
            mode.
          </li>
          <li>
            WSL2 and Docker Desktop with {conditions.dockerCpus} CPUs and {conditions.dockerMemoryGiB} GiB. The system under test on cores{' '}
            {conditions.systemCpus}, the load generator on {conditions.clientCpus}.
          </li>
          <li>
            Images, each recorded with its digest:{' '}
            {conditions.images.map((image, index) => (
              <span key={image}>
                {index > 0 && ', '}
                <code>{image}</code>
              </span>
            ))}
            .
          </li>
        </ul>
      ))}
    </>
  )
}

function counts(cases: readonly [string, number][]): string {
  return cases.length === 0 ? '—' : cases.map(([name, runs]) => `${name} ${String(runs)}`).join(', ')
}

export default function ResultsPage() {
  const results = committedResults()
  const e2InTheFirstEpoch = inEpoch(results.e2, 1)
  const e2 = sessionsAt('E2', e2InTheFirstEpoch, rerunCommit)
  const e2AtTheRoomFaults = sessionsAt('E2', e2InTheFirstEpoch, commitOf('E3-room', results.e3Room))
  const e4 = sessionsAt('E4', results.e4, rerunCommit)
  const e2InTheSecondEpoch = inEpoch(results.e2, 2)
  const secondBaseline = baselineOf('E2', e2InTheSecondEpoch)
  const sessions = [...results.e1a, ...results.e1b, ...results.e1b20k, ...results.e3, ...e2AtTheRoomFaults, ...e2, ...results.e3Room, ...e4, ...results.e6]
  const ladder = ladderOf(results.e1a)
  const lowest = ladder[0] ?? 0
  const top = ladder.at(-1) ?? 0
  const capacities = capacitiesOf(results.e1a).sort((a, b) => approaches.indexOf(a.approach) - approaches.indexOf(b.approach) || a.connections - b.connections)
  const probed = capacities.flatMap(({ probe }) => probe ?? [])
  const e1bCells = cellsOf(results.e1b)
  const e3Cells = cellsOf(results.e3)
  const faultFree = (cell: Cell) => faultFreeIn(cell.fault === 'postgres-slowed' ? e3Cells : e1bCells, cell)
  const faulted = e3Cells.filter((cell) => cell.fault !== null).sort((a, b) => order(a) - order(b))
  const e2Cells = cellsOf(e2)
  const e2CellsAtTheRoomFaults = cellsOf(e2AtTheRoomFaults)
  const e3RoomCells = cellsOf(results.e3Room)
  const roomSetup = seriesSetupOf('E2', e2)
  const roomFaultSetup = seriesSetupOf('E3-room', results.e3Room)
  const fleetSetup = seriesSetupOf('E4', e4)
  const withoutTheRoom = (cell: Cell) => sameSetupIn(e1bCells, { ...cell, room: undefined })
  const roomFaultFree = (cell: Cell) => faultFreeIn(cell.fault === 'postgres-slowed' ? e3RoomCells : e2CellsAtTheRoomFaults, cell)
  const roomFaulted = e3RoomCells.filter((cell) => cell.fault !== null).sort((a, b) => order(a) - order(b))
  const soldBeforeTheFault = soldOutBeforeTheFault(roomFaulted)
  const leftUnsold = unsoldOf(results.e3Room, roomFaultFixes)
  const roomFaultBefore = setupsBeforeFixes(results.e3Room, roomFaultFixes)
  const fleetCells = cellsOf(e4).sort(
    (a, b) =>
      Number(a.room !== undefined) - Number(b.room !== undefined) ||
      Number(a.fleet?.limits ?? false) - Number(b.fleet?.limits ?? false) ||
      Number(a.room?.lineOrder === 'arrival') - Number(b.room?.lineOrder === 'arrival') ||
      (a.fleet?.addresses ?? 0) - (b.fleet?.addresses ?? 0),
  )
  const earlyCells = cellsOf(results.e4Early).sort((a, b) => (a.fleet?.addresses ?? 0) - (b.fleet?.addresses ?? 0))
  const fromTheStart = (cell: Cell) => sameSetupIn(fleetCells, { ...cell, fleet: cell.fleet && { ...cell.fleet, swarmLeadMs: 0 } })
  const earlyHolds = holdsAgainst(earlyCells, earlyPressPrediction)
  const pressRows = [
    { series: 'e4', sessions: e4, cells: earlyCells.map(fromTheStart) },
    { series: 'e4-early', sessions: results.e4Early, cells: earlyCells },
  ]
  const scripts = scriptRunsOf(results.e5)
  const solveRows = [
    ...scripts.passed.flatMap((run) => scriptSolvers(run).map(([solver, rate]) => ({ file: fileOf(run), solver, cost: scriptCostOf(run, rate) }))),
    ...results.phones.flatMap((phone) => phoneCostsOf(phone).map((cost) => ({ file: fileOf(phone), solver: phoneSolver(phone.model, cost), cost }))),
  ]
  const sweepSetup = sweepSetupOf(results.e6)
  const expiryCells = expiryCellsOf(results.e6)
  const expiryHolds = spreadOf(expiryCells.flatMap(({ holds }) => (holds ? [holds.min, holds.max] : [])))
  const sweepTicks = expiryCells.map((cell) => plain(cell.sweepTickMs))
  return (
    <main className="wide">
      <p>
        <Link href="/">Back to the demo</Link>
      </p>
      <h1>What the lab measured</h1>
      <p>
        These numbers come from the lab on my laptop, read from the summaries committed in <code>bench/results</code> when this page was built. Each figure is
        the median over the runs of the sessions that stood, with the range under it, and a difference smaller than the range isn&apos;t a difference. The live
        demo isn&apos;t measured here: it runs under CPU quotas on a shared server, so it shows behaviour, not speed.
      </p>

      <section>
        <h2>Where they were taken</h2>
        <ConditionsBlock sessions={sessions} />
        <p className="muted">
          The commit floor, the <code>fsync</code>s a second this disk can do, fell from about 500 to about 300 between 2026-11-05 and 2026-11-07. The one
          change on record in between is a restart of the WSL VM. Windows itself flushes about 300 a second on that disk, so either the disk got slower or the
          VM didn&apos;t pass every flush through before, and there is no reading from before to tell which. Every series below ran after the fall, and so did
          all of E0 but its first run, which is marked in its table. In December the floor went back up, and the sessions taken since are a second epoch in two
          sections of their own, after the bots. The older series stay in the repo but aren&apos;t put next to these: <code>e1b</code>, <code>e1b-20k</code> and{' '}
          <code>e1b-naive</code> ran at the old floor, and <code>e1a</code> ran at the new one but at an older commit and without <code>redis</code> and{' '}
          <code>queue</code>.
        </p>
      </section>

      <section>
        <h2>Capacity without the room</h2>
        <p>
          Each line at a constant purchase rate, stepped from {plain(lowest)} to {plain(top)} a second.
        </p>
        <Validity folder="e1a-all" sessions={results.e1a} />
        <FloorsLine sessions={results.e1a} />
        <Scroll>
          <table>
            <thead>
              <tr>
                <th>Approach</th>
                <th>Connections</th>
                <th>Sessions</th>
                <th>Sustained</th>
                <th>Ceiling</th>
                <th>Probe</th>
              </tr>
            </thead>
            <tbody>
              {capacities.map((capacity) => (
                <tr key={`${capacity.approach} ${String(capacity.connections)}`}>
                  <td>
                    <code>{capacity.approach}</code>
                  </td>
                  <td>{capacity.connections}</td>
                  <td>{capacity.sessions}</td>
                  <td>
                    {capacity.sustainedNothing === capacity.sessions ? `under ${plain(lowest)}` : <Measured spread={capacity.sustained} format={plain} />}
                    {capacity.sustainedNothing > 0 && capacity.sustainedNothing < capacity.sessions && (
                      <small>
                        under {plain(lowest)} in {capacity.sustainedNothing}
                      </small>
                    )}
                  </td>
                  <td>
                    <Measured spread={capacity.ceiling} format={plain} />
                    {capacity.ceiling !== undefined && capacity.ceiling.median >= 0.95 * top && <small>capped by the ladder</small>}
                  </td>
                  <td>
                    {capacity.probe === undefined ? (
                      '—'
                    ) : (
                      <>
                        <Measured spread={capacity.probe.achieved} format={plain} />
                        <small>
                          offered {plain(capacity.probe.offered)}, {capacity.probe.runs} single runs
                        </small>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
        <ul className="muted">
          <li>Sustained: the highest rate it kept up with p99 under 100 ms, no errors and at least 95% of the offered rate achieved.</li>
          <li>
            Ceiling: the most purchases a second it achieved at any step. The ladder stops at {plain(top)}, so where a line reached the top, its ceiling is the
            ladder&apos;s and not the line&apos;s.
          </li>
          {probed.length > 0 && (
            <li>
              Probe: purchases a second achieved when offered {plain(probed[0]?.offered ?? 0)}, one run per session after the closing anchor, outside the
              ladder&apos;s rules, for the lines that reached the top.
            </li>
          )}
        </ul>
      </section>

      <section>
        <h2>The drop without the room, up to 10,000 buyers</h2>
        <p>1,000 units and a burst of buyers in one second, then a tail. Every approach, with naive there to show the checker catches an oversell.</p>
        <Validity folder="e1b-all" sessions={results.e1b} />
        <FloorsLine sessions={results.e1b} />
        <DropTable cells={e1bCells} />
        <DropLines />
        <p className="muted">
          The unsampled twin is a <code>redis</code> run without the slot sampler, so its numbers show what the sampling costs.
        </p>
      </section>

      <section>
        <h2>The drop without the room, 20,000 buyers</h2>
        <p>
          The Postgres approaches at 20,000. <code>redis</code> and <code>queue</code> ran as probes only, since at 20,000 arrivals in a second the generator is
          past its ceiling of about 10,000 a second on four vCPUs, and their runs lagged over the 20 ms limit.
        </p>
        <Validity folder="e1b-all-20k" sessions={results.e1b20k} />
        <FloorsLine sessions={results.e1b20k} />
        <DropTable cells={cellsOf(results.e1b20k)} />
        <p className="muted">
          A probe row is single runs, one per session after the closing anchor, never retried, and outside the series&apos; median rule. Its figures come from
          runs the series didn&apos;t count, and the row says how many of them were usable.
        </p>
      </section>

      <section>
        <h2>Faults during the drop</h2>
        <p>10,000 buyers with a fault injected while they buy, compared with the same approach without it at the same commit.</p>
        <Validity folder="e3" sessions={results.e3} />
        <FloorsLine sessions={results.e3} />
        <Scroll>
          <table>
            <thead>
              <tr>
                <th>Approach</th>
                <th className="text">Fault</th>
                <th>Runs</th>
                <th>Sold out, ms</th>
                <th>Without it, ms</th>
                <th>Hold p99, ms</th>
                <th>Without it, ms</th>
                <th>Errors, %</th>
                <th>Verdict</th>
              </tr>
            </thead>
            <tbody>
              {faulted.map((cell) => {
                const baseline = faultFree(cell)
                return (
                  <tr key={setupKeyOf(cell)}>
                    <td>
                      <code>{cell.approach}</code>
                    </td>
                    <td className="text">{cell.fault === null ? '' : faultNames[cell.fault]}</td>
                    <td>{cell.runs}</td>
                    <td>
                      <SoldOut cell={cell} />
                    </td>
                    <td>
                      <SoldOut cell={baseline} />
                    </td>
                    <td>
                      <Measured spread={cell.holdP99Ms} format={ms} />
                    </td>
                    <td>
                      <Measured spread={baseline?.holdP99Ms} format={ms} />
                    </td>
                    <td>
                      <Measured spread={cell.errorShare} format={share} />
                    </td>
                    <td>
                      {cell.asExpected} of {cell.runs}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </Scroll>
        <ul className="muted">
          <li>Without it: the same approach at 10,000 buyers with no fault, and for the slowed Postgres, through the same proxy with no delay.</li>
          <li>Hold p99: per request, as in the drop tables.</li>
          <li>Verdict: runs where the checker found nothing wrong after the fault.</li>
        </ul>
      </section>

      <section>
        <h2>The drop with the room</h2>
        <p>
          {plain(roomSetup.stock)} units and {plain(roomSetup.burst)} buyers and the tail, with {share(roomSetup.earlyShare)}% of them arriving while the room
          is open before the start, each solving the proof of work in a phone&apos;s measured time. The room lets each approach&apos;s buyers in at a share of
          what it sustained in the capacity runs above.
        </p>
        <Validity folder="e2" sessions={e2} />
        <EarlierSessions all={e2InTheFirstEpoch} read={e2} fixes={roomRerunFixes} />
        <FloorsLine sessions={e2} />
        <RoomTable cells={e2Cells} without={withoutTheRoom} />
        <ul className="muted">
          <li>
            Share: of the rate the approach sustained in the capacity sessions, their median, held for the whole series. Rate: the buyers a second that share
            let in.
          </li>
          <li>
            Let in: buyers the room let in during the drop. It lets in as many as the stock counter says are left, so units that come back go out again, and a
            counter that goes wrong, as naive&apos;s does, lets in more.
          </li>
          <li>No room: the same approach and buyers in the drop without the room above, at its own commit.</li>
          <li>Admission p50 and p99: per buyer let in, from arriving, or from the start for anyone who came before it, to being let in.</li>
          <li>Inversions: of the pairs of buyers in the line, the share where the one further back got a unit and the one ahead didn&apos;t.</li>
          <li>Hold, oversell, unsold and verdict: as in the drop tables.</li>
        </ul>
      </section>

      <section>
        <h2>Faults with the room</h2>
        <p>
          {plain(roomFaultSetup.burst)} buyers for {plain(roomFaultSetup.stock)} units with the room in front, each kill or Redis fault landing once the room
          was letting people in.
        </p>
        <Validity folder="e3-room" sessions={results.e3Room} />
        <FloorsLine sessions={results.e3Room} />
        <Scroll>
          <table>
            <thead>
              <tr>
                <th>Approach</th>
                <th className="text">Fault</th>
                <th>Runs</th>
                <th>Sold out, ms</th>
                <th>Without it, ms</th>
                <th>Hold p99, ms</th>
                <th>Without it, ms</th>
                <th>Errors, %</th>
                <th>Unsold</th>
                <th>Verdict</th>
              </tr>
            </thead>
            <tbody>
              {roomFaulted.map((cell) => {
                const baseline = roomFaultFree(cell)
                return (
                  <tr key={setupKeyOf(cell)}>
                    <td>
                      <code>{cell.approach}</code>
                      <BeforeAFix before={roomFaultBefore} cell={cell} />
                    </td>
                    <td className="text">{cell.fault === null ? '' : faultNames[cell.fault]}</td>
                    <td>{cell.runs}</td>
                    <td>
                      <SoldOut cell={cell} />
                    </td>
                    <td>
                      <SoldOut cell={baseline} />
                    </td>
                    <td>
                      <Measured spread={cell.holdP99Ms} format={ms} />
                    </td>
                    <td>
                      <Measured spread={baseline?.holdP99Ms} format={ms} />
                    </td>
                    <td>
                      <Measured spread={cell.errorShare} format={share} />
                    </td>
                    <td>
                      <Measured spread={cell.unsold} format={plain} />
                    </td>
                    <td>
                      {cell.asExpected} of {cell.runs}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </Scroll>
        <ul className="muted">
          <li>
            Without it: the same approach with the room at the same share and no fault, from the drop with the room as measured at{' '}
            {commitsOf(e2AtTheRoomFaults)}, the commit these ran at, and for the slowed Postgres, through the same proxy with no delay. For <code>redis</code>{' '}
            that baseline ran with the bug that #135 fixed, too, so it sold out later than the drop with the room above shows.
          </li>
          <li>
            Unsold: units left when the drop ended. The checker calls a run clean when every unit is sold, held or back in stock, so a unit left unsold
            doesn&apos;t fail it.
          </li>
        </ul>
        <Validity folder="e2" sessions={e2AtTheRoomFaults} />
        {soldBeforeTheFault.length > 0 && (
          <p className="muted">
            <FaultedCells cells={soldBeforeTheFault} /> sold out before the fault landed in every run. The fault hit once every unit was held, so those rows
            test paying and giving units back, not selling.
          </p>
        )}
        {leftUnsold.map(({ cell, approach, fault, runs, most, fixed }) => (
          <p className="muted" key={`${fixed.commit} ${cell}`}>
            At {fixed.commit}, <code>{approach}</code> with {fault === null ? 'no fault' : faultNames[fault]} ended with{' '}
            {most === 1 ? 'a unit' : `${plain(most)} units`} unsold in {runs === 1 ? 'one run' : `${plain(runs)} runs`}, from the bug fixed in {fixed.fix}.
          </p>
        ))}
        <FixedBugNotes fixes={roomFaultFixes} />
      </section>

      <section>
        <h2>Bots against the defenses</h2>
        <p>
          {plain(fleetSetup.burst)} buyers and the tail for {plain(fleetSetup.stock)} units, and a simulated fleet: accounts that join the line from many
          addresses, bots that press the purchase API from just before the start, and bots that try to get around the room. With the room on,{' '}
          {share(fleetSetup.earlyShare)}% of the people arrive while it is open before the start.
        </p>
        <Validity folder="e4" sessions={e4} />
        <EarlierSessions all={results.e4} read={e4} fixes={fleetRerunFixes} />
        <FloorsLine sessions={e4} />
        <Scroll>
          <table>
            <thead>
              <tr>
                <th className="text">Room</th>
                <th className="text">Before the start</th>
                <th className="text">Proof of work</th>
                <th className="text">Limits</th>
                <th>Fleet addresses</th>
                <th>Runs</th>
                <th>Units to the fleet, %</th>
                <th>Holds to the fleet, %</th>
                <th>Hammer&apos;s units, %</th>
                <th>In the line</th>
                <th>Sold out, ms</th>
                <th>Verdict</th>
              </tr>
            </thead>
            <tbody>
              {fleetCells.map((cell) => (
                <tr key={setupKeyOf(cell)}>
                  <td className="text">{yesNo(cell.room !== undefined)}</td>
                  <td className="text">{cell.room === undefined ? '—' : lineOrderNames[cell.room.lineOrder]}</td>
                  <td className="text">{cell.room === undefined ? '—' : yesNo(cell.fleet?.proofOfWork)}</td>
                  <td className="text">{yesNo(cell.fleet?.limits)}</td>
                  <td>{cell.fleet === undefined ? '—' : plain(cell.fleet.addresses)}</td>
                  <td>{cell.runs}</td>
                  <td>
                    <Measured spread={cell.fleet?.units} format={share} />
                  </td>
                  <td>
                    <Measured spread={cell.fleet?.holds} format={share} />
                  </td>
                  <td>
                    <Measured spread={cell.fleet?.hammerUnits} format={share} />
                  </td>
                  <td>
                    <Measured spread={cell.room?.joined} format={plain} />
                    {cell.room?.humans !== undefined && <small>of {spreadText(cell.room.humans, plain)}</small>}
                  </td>
                  <td>
                    <SoldOut cell={cell} />
                  </td>
                  <td>
                    {cell.asExpected} of {cell.runs}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
        <ul className="muted">
          <li>Before the start: how the room orders the people who join while it is open before the start, by a lottery or first come, first served.</li>
          <li>Proof of work: asked only when joining the room.</li>
          <li>Limits: three new accounts an hour and three places in the line for each address, and one unit for each account.</li>
          <li>
            Units and holds to the fleet: the share of all units sold, and of all holds, that went to the fleet&apos;s accounts. Hammer&apos;s units: the share
            of all units that went to the fleet&apos;s bots pressing the purchase API, which is part of the fleet&apos;s.
          </li>
          <li>In the line: the people who got a place in it, of all who came, bots apart.</li>
        </ul>
      </section>

      <section>
        <h2>The drop with the room, second epoch</h2>
        <p>
          In December the commit floor went back up, and the first three sessions of the drop with the room on it each opened about a third faster than the
          baseline and were sent back. So I started a second epoch, with a baseline of its own, the first session in it that stood untraced. These sessions let
          each approach in at the same rates as the drop with the room above, and nothing in this section or the next is set beside a time from the sections
          above.
        </p>
        <ConditionsBlock sessions={[...e2InTheSecondEpoch, ...results.e4Early]} />
        <Validity folder="e2" sessions={e2InTheSecondEpoch} baseline={secondBaseline} />
        <FloorsLine sessions={e2InTheSecondEpoch} />
        <RoomTable cells={cellsOf(e2InTheSecondEpoch)} />
        <ul className="muted">
          <li>Columns as in the drop with the room above, without the drop with no room, which hasn&apos;t run in this epoch.</li>
        </ul>
      </section>

      <section>
        <h2>The fleet pressing early, second epoch</h2>
        <p>
          The bots&apos; two rows above with the limits on and no room, run again with the fleet&apos;s buying accounts pressing ahead of the start, as its
          hammer does. Before the first run I wrote down what I expected for the fleet&apos;s share of the holds:{' '}
          {listOf(
            'and',
            earlyHolds.map(
              ({ addresses, lowPercent, highPercent }) => `about ${plain(lowPercent)} to ${plain(highPercent)}% with ${plain(addresses)} addresses`,
            ),
          )}
          . {earlyHolds.map(heldText).join(' ')}
        </p>
        <Validity folder="e4-early" sessions={results.e4Early} baseline={secondBaseline} />
        <FloorsLine sessions={results.e4Early} />
        <Scroll>
          <table>
            <thead>
              <tr>
                <th className="text">Series</th>
                <th>Commit</th>
                <th>Epoch</th>
                <th>Flush, fsyncs a second</th>
                <th className="text">Fleet presses</th>
                {earlyCells.map((cell) => (
                  <th key={`holds ${setupKeyOf(cell)}`}>Holds to the fleet with {plain(cell.fleet?.addresses ?? 0)} addresses, %</th>
                ))}
                {earlyCells.map((cell) => (
                  <th key={`units ${setupKeyOf(cell)}`}>Units to the fleet with {plain(cell.fleet?.addresses ?? 0)} addresses, %</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pressRows.map(({ series, sessions: read, cells }) => {
                const lead = cells.find((cell) => cell !== undefined)?.fleet?.swarmLeadMs
                return (
                  <tr key={series}>
                    <td className="text">
                      <code>{series}</code>
                    </td>
                    <td>{commitsOf(read)}</td>
                    <td>{[...new Set(read.map(({ epoch }) => epoch))].join(', ')}</td>
                    <td>
                      <Measured spread={floorsOf(read).fsyncPerSecond} format={plain} />
                    </td>
                    <td className="text">{lead === undefined ? '—' : lead === 0 ? 'from the start' : `${plain(lead)} ms early`}</td>
                    {cells.map((cell, index) => (
                      <td key={`holds ${String(index)}`}>
                        <Measured spread={cell?.fleet?.holds} format={share} />
                      </td>
                    ))}
                    {cells.map((cell, index) => (
                      <td key={`units ${String(index)}`}>
                        <Measured spread={cell?.fleet?.units} format={share} />
                      </td>
                    ))}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </Scroll>
        <ul className="muted">
          <li>Flush: the commit floor in the row&apos;s sessions that stood.</li>
          <li>Fleet presses: when the fleet&apos;s buying accounts press the purchase API, from the start or ahead of it.</li>
          <li>Holds and units to the fleet: as in the bots&apos; table above.</li>
        </ul>
        <p className="muted">
          This is the one place the page sets the two epochs side by side, and only on the fleet&apos;s shares of the holds and the units. The holds are the
          comparison I set down before the first early run. The rows ran at different commits on different floors, so the gap shows roughly how big the effect
          is, and it isn&apos;t an exact comparison.
        </p>
      </section>

      <section>
        <h2>What the proof of work costs</h2>
        <p>
          The challenge a buyer solves to join the room, solved the way a script would and on a phone. The script stands for a bot that can rent as many cores
          as it wants, and the phone for the person the challenge slows down.
        </p>
        <p className="muted">
          From <code>bench/results/e5</code>, the script at {commitsOf(scripts.passed)} and the phone at {commitsOf(results.phones)}.
          {scripts.failed.length > 0 && ` The script's runs at ${commitsOf(scripts.failed)} failed their checks and are left out.`}
        </p>
        <Scroll>
          <table>
            <thead>
              <tr>
                <th className="text">Solver</th>
                <th>Bits</th>
                <th>Solves</th>
                <th>Million hashes a second</th>
                <th>Solve p50, ms</th>
                <th>Solve p99, ms</th>
              </tr>
            </thead>
            <tbody>
              {solveRows.map(({ file, solver, cost }) => (
                <tr key={`${file} ${solver}`}>
                  <td className="text">{solver}</td>
                  <td>{cost.difficulty}</td>
                  <td>{cost.solves}</td>
                  <td>{decimals(cost.hashesPerSecond / 1_000_000, 2)}</td>
                  <td>{ms(cost.p50Ms)}</td>
                  <td>{cost.p99Ms === undefined ? '—' : ms(cost.p99Ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
        <ul className="muted">
          <li>openssl and Node: each real solve&apos;s hashes at the solver&apos;s measured rate, so the work is real and the speed is theirs.</li>
          <li>The phone: Chrome on it, on the /pow page, with its own times at the top difficulty.</li>
          <li>
            Scaled: each solve&apos;s hashes from the easier pass, scaled up to the top difficulty at that pass&apos;s own rate, the times the generator draws
            for people joining the room. The top pass hashed a little slower, and its median is lower only because its challenges happened to need fewer hashes.
          </li>
          <li>Solve p99: only from {realPercentileFrom} solves or more.</li>
        </ul>
        {scripts.passed.map((run) => (
          <p className="muted" key={fileOf(run)}>
            The script spends {plain(run.coreSecondsPerJoinsCosted)} core-seconds on {plain(run.joinsCosted)} joins, and the API {decimals(run.checkUs, 1)} µs
            on a check.
          </p>
        ))}
      </section>

      {results.campaigns.map((campaign) => (
        <section key={campaign.date}>
          <h2>Random faults, {campaign.runs.length} runs</h2>
          <p>
            Each run drew an approach, a fault and the moment to inject it at random, from <code>bench/results/campaign/{campaign.date}</code> at{' '}
            {short(campaign.commit)}. {campaign.runs.filter((run) => run.wrong > 0).length} of them ended with a wrong verdict. It judges verdicts, not speed,
            so it ran on the laptop in everyday use rather than emptied.
          </p>
          <Scroll>
            <table>
              <thead>
                <tr>
                  <th>Approach</th>
                  <th className="text">Fault</th>
                  <th>Runs</th>
                  <th>Wrong</th>
                  <th className="text">Where it landed</th>
                  <th className="text">What came of it</th>
                </tr>
              </thead>
              <tbody>
                {faultKindsOf(campaign).map((kind) => (
                  <tr key={`${kind.approach} ${kind.fault}`}>
                    <td>
                      <code>{kind.approach}</code>
                    </td>
                    <td className="text">{faultNames[kind.fault]}</td>
                    <td>{kind.runs}</td>
                    <td>{kind.wrong}</td>
                    <td className="text landed">{counts(kind.landed)}</td>
                    <td className="text landed">{counts(kind.outcomes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
          <ul className="muted">
            <li>Where it landed: when the fault hit the drop.</li>
            <li>What came of it: the cases the campaign checks for that fault.</li>
            <li>Both count runs, once per case even when the worker, killed twice in a run, hit it both times. A case at 0 was never reached.</li>
          </ul>
        </section>
      ))}

      <section>
        <h2>How late expiry is</h2>
        <p>
          {plain(sweepSetup.burst)} buyers for {plain(sweepSetup.stock)} units with <code>{sweepSetup.approach}</code> and holds of 10 seconds, with the sweeper
          that gives unpaid holds back running every {listOf('or', sweepTicks)} ms. Lateness is how long after its deadline a hold went back to stock.
        </p>
        <Validity folder="e6" sessions={results.e6} />
        <FloorsLine sessions={results.e6} />
        <Scroll>
          <table>
            <thead>
              <tr>
                <th>Sweep every, ms</th>
                <th>Runs</th>
                <th>Expired holds</th>
                <th>Lateness p50, ms</th>
                <th>Lateness p99, ms</th>
                <th>Sweeper busy, %</th>
              </tr>
            </thead>
            <tbody>
              {expiryCells.map((cell) => (
                <tr key={cell.sweepTickMs}>
                  <td>{plain(cell.sweepTickMs)}</td>
                  <td>{cell.runs}</td>
                  <td>
                    <Measured spread={cell.holds} format={plain} />
                  </td>
                  <td>
                    <Measured spread={cell.latenessP50Ms} format={ms} />
                  </td>
                  <td>
                    <Measured spread={cell.latenessP99Ms} format={ms} />
                  </td>
                  <td>
                    <Measured spread={cell.busyShare} format={share} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
        <ul className="muted">
          <li>Expired holds: the holds in a run that ran out unpaid and went back to stock.</li>
          <li>
            Lateness p50 and p99: over those holds, from the deadline to the moment the hold went back.
            {expiryHolds !== undefined && expiryHolds.max < 100 && (
              <> With {rangeText(expiryHolds, plain) ?? plain(expiryHolds.max)} holds a run, p99 is the latest single hold, so it jumps from run to run.</>
            )}
          </li>
          <li>Sweeper busy: the share of the time each worker spent sweeping, one value per worker in each run.</li>
        </ul>
        <p className="muted">
          At the 50 and 200 ms intervals the median follows the interval and the tail doesn&apos;t. In the workers&apos; raw logs, which these summaries
          don&apos;t keep, the slow sweeps came in the seconds when holds were given back and the returned units were bought again. Those logs can&apos;t tell
          what the sweeps waited on in the database.
        </p>
      </section>

      <section>
        <h2>The lab checking itself</h2>
        <p>Before a series, the lab checks the laptop and its own tools, with nothing else running.</p>
        <Scroll>
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Commit</th>
                <th>Epoch</th>
                <th className="text">Passed</th>
                <th>Planted loads</th>
                <th>Generator</th>
                <th>Pool lag p99, ms</th>
                <th>Replica</th>
                <th>Logical</th>
              </tr>
            </thead>
            <tbody>
              {results.e0.map((run) => (
                <tr key={run.name}>
                  <td>
                    {run.date} {run.name}
                    {run.date < oldFloorBefore && <small>at the old floor</small>}
                    {run.epoch === 1 && run.date >= fastFlushAgainBy && <small>on the fast flush</small>}
                  </td>
                  <td>{short(run.commit)}</td>
                  <td>{run.epoch}</td>
                  <td className="text">
                    {run.passes ? 'yes' : 'no'}
                    {run.noise.map((reason, index) => (
                      <small key={index}>{reason}</small>
                    ))}
                  </td>
                  <td>{run.plantedCaught ? 'caught' : 'missed'}</td>
                  <td>{run.generatorPasses ? 'agrees with k6' : 'differs from k6'}</td>
                  <td>
                    {ms(run.pool.lagP99Ms)}
                    <small>
                      {plain(run.pool.rate)} a second on {run.pool.vcpus} vCPUs
                    </small>
                  </td>
                  <td>{plain(run.walLevels.replica)}</td>
                  <td>{plain(run.walLevels.logical)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
        <ul className="muted">
          <li>Planted loads: an idle window the quiet rules let through, and three loads (CPU and IO in the VM, CPU in Windows) they have to catch.</li>
          <li>Generator: my load generator against k6 on the same schedule, with a planted stall it has to show.</li>
          <li>
            Epoch: the stretch of sessions held to one baseline. A summary from before the lab wrote its epoch counts as epoch 1, so the runs marked on the fast
            flush count as epoch 1 although their replica and logical figures are the second epoch&apos;s.
          </li>
          <li>Pool lag p99: the worst schedule lag of the generator&apos;s connection pool at the rate the series send.</li>
          <li>
            Replica and logical: the reference cell&apos;s purchases a second with Postgres at <code>wal_level</code> replica and logical, since the checker
            reads the logical WAL.
          </li>
        </ul>
        <p className="muted">
          The pool&apos;s lag reached 6.4 to 9.9 ms in E0 10, 12, 13 and 15, against 3.7 to 5.9 in every other run. Those four came on one boot of the laptop
          and only at commits that put each lab container in a cgroup of its own (#146), and these runs can&apos;t yet separate the two. The pool step chose the
          same pool every time, and every run in a series is held to its own limit on the generator&apos;s lag.
        </p>
      </section>
    </main>
  )
}
