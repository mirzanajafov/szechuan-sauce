import { approaches } from '@szechuan/contracts'
import type { Metadata } from 'next'
import Link from 'next/link'
import type { ReactNode } from 'react'
import {
  type Cell,
  capacitiesOf,
  cellsOf,
  expiryCellsOf,
  faultKindsOf,
  floorsOf,
  ladderOf,
  type Spread,
  spreadOf,
  sweepSetupOf,
  validityOf,
} from '../../results.ts'
import { type AnchorMeasure, committedResults, type Conditions, type Fault, type Session, type Stop } from '../../server/results-files.ts'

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

const oldFloorBefore = '2026-11-06'

const decimals = (value: number, digits: number) => value.toLocaleString('en-US', { maximumFractionDigits: digits })
const ms = (value: number) => decimals(value, value < 10 ? 1 : 0)
const share = (value: number) => decimals(value * 100, 1)
const plain = (value: number) => decimals(value, 0)
const short = (commit: string) => commit.slice(0, 7)
const commitsOf = (sessions: readonly Session[]) => [...new Set(sessions.map((session) => short(session.commit)))].join(', ')
const order = (cell: Cell) => approaches.indexOf(cell.approach)
const sessionName = (name: string) => name.replace('-', ' ')
const orList = (items: readonly string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1) ?? ''}`)

function stopText(name: string, stop: Stop): string {
  if ('moves' in stop) {
    const moves = stop.moves.map(
      ({ measure, percent, from }) => `${measureNames[measure]} ${percent < 0 ? 'fell' : 'rose'} ${decimals(Math.abs(percent), 1)}% from ${from}`,
    )
    return `${sessionName(name)} was sent back: its ${stop.by}'s ${moves.join(' and its ')}.`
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

function Scroll({ children }: { children: ReactNode }) {
  return <div className="scroll">{children}</div>
}

function Validity({ folder, sessions }: { folder: string; sessions: readonly Session[] }) {
  const validity = validityOf(sessions)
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
            <tr key={`${cell.approach} ${String(cell.burst)} ${cell.role}`}>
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
  const sessions = [...results.e1a, ...results.e1b, ...results.e1b20k, ...results.e3, ...results.e6]
  const ladder = ladderOf(results.e1a)
  const lowest = ladder[0] ?? 0
  const top = ladder.at(-1) ?? 0
  const capacities = capacitiesOf(results.e1a).sort((a, b) => approaches.indexOf(a.approach) - approaches.indexOf(b.approach) || a.connections - b.connections)
  const probed = capacities.flatMap(({ probe }) => probe ?? [])
  const e1bCells = cellsOf(results.e1b)
  const e3Cells = cellsOf(results.e3)
  const faultFree = (cell: Cell) =>
    cell.fault === 'postgres-slowed'
      ? e3Cells.find((other) => other.approach === cell.approach && other.fault === null && other.proxied)
      : e1bCells.find((other) => other.approach === cell.approach && other.burst === cell.burst && other.role === 'cell')
  const faulted = e3Cells.filter((cell) => cell.fault !== null).sort((a, b) => order(a) - order(b))
  const sweepSetup = sweepSetupOf(results.e6)
  const expiryCells = expiryCellsOf(results.e6)
  const expiryHolds = spreadOf(expiryCells.flatMap(({ holds }) => (holds ? [holds.min, holds.max] : [])))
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
          all of E0 but its first run, which is marked in its table. The older series stay in the repo but aren&apos;t put next to these: <code>e1b</code>,{' '}
          <code>e1b-20k</code> and <code>e1b-naive</code> ran at the old floor, and <code>e1a</code> ran at the new one but at an older commit and without{' '}
          <code>redis</code> and <code>queue</code>.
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
                  <tr key={`${cell.approach} ${String(cell.fault)}`}>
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
          that gives unpaid holds back running every {orList(expiryCells.map((cell) => plain(cell.sweepTickMs)))} ms. Lateness is how long after its deadline a
          hold went back to stock.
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
                  </td>
                  <td>{short(run.commit)}</td>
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
          <li>Pool lag p99: the worst schedule lag of the generator&apos;s connection pool at the rate the series send.</li>
          <li>
            Replica and logical: the reference cell&apos;s purchases a second with Postgres at <code>wal_level</code> replica and logical, since the checker
            reads the logical WAL.
          </li>
        </ul>
      </section>

      <section>
        <h2>Still to be measured</h2>
        <ul>
          <li>The drop with the waiting room in front: the same approaches, with the line&apos;s fairness and what the room costs the sell-out.</li>
          <li>Faults with the waiting room in front.</li>
          <li>
            Bots in a series: the share of the stock a bot fleet gets with the defenses and without them. The defenses were smoke-tested, and those numbers are
            in the design notes.
          </li>
        </ul>
      </section>
    </main>
  )
}
