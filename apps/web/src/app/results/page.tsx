import { approaches } from '@szechuan/contracts'
import type { Metadata } from 'next'
import Link from 'next/link'
import type { ReactNode } from 'react'
import { type Cell, capacitiesOf, cellsOf, faultKindsOf, floorsOf, type Spread, validityOf } from '../../results.ts'
import { committedResults, type Conditions, type Fault, type Session } from '../../server/results-files.ts'

export const dynamic = 'force-static'

export const metadata: Metadata = {
  title: 'Szechuan results',
  description: 'What the lab measured: four ways to sell 1,000 packets to a burst of buyers, with the checker run after every drop.',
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

const decimals = (value: number, digits: number) => value.toLocaleString('en-US', { maximumFractionDigits: digits })
const ms = (value: number) => decimals(value, value < 10 ? 1 : 0)
const share = (value: number) => decimals(value * 100, 1)
const plain = (value: number) => decimals(value, 0)
const short = (commit: string) => commit.slice(0, 7)
const commitsOf = (sessions: readonly Session[]) => [...new Set(sessions.map((session) => short(session.commit)))].join(', ')
const order = (cell: Cell) => approaches.indexOf(cell.approach)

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

function Scroll({ children }: { children: ReactNode }) {
  return <div className="scroll">{children}</div>
}

function Validity({ folder, sessions }: { folder: string; sessions: readonly Session[] }) {
  const { sessions: count, stopped, runs, used, notCounted } = validityOf(sessions)
  return (
    <div className="muted">
      <p>
        From <code>bench/results/{folder}</code> at {commitsOf(sessions)}: {count - stopped.length} of {count} sessions stood, and {used} of {runs} runs were
        used.
      </p>
      {stopped.length > 0 && (
        <ul>
          {stopped.map(({ name, reason }) => (
            <li key={name}>
              {name} was sent back, since {reason}.
            </li>
          ))}
        </ul>
      )}
      {notCounted.length > 0 && (
        <details>
          <summary>{notCounted.length} attempts weren&apos;t counted</summary>
          <ul>
            {notCounted.map((reason, index) => (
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
      {cell.role !== 'cell' && <small>{cell.role}</small>}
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
            <th>Winners p50, ms</th>
            <th>Winners p99, ms</th>
            <th>Told no p50, ms</th>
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
                {cell.neverSoldOut === cell.runs ? 'never' : <Measured spread={cell.soldOutMs} format={ms} />}
                {cell.neverSoldOut > 0 && cell.neverSoldOut < cell.runs && <small>never in {cell.neverSoldOut}</small>}
              </td>
              <td>
                <Measured spread={cell.winnersP50Ms} format={ms} />
              </td>
              <td>
                <Measured spread={cell.winnersP99Ms} format={ms} />
              </td>
              <td>
                <Measured spread={cell.toldNoP50Ms} format={ms} />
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
      <li>Winners p50 and p99: from when a buyer was scheduled to press, to the hold.</li>
      <li>Told no p50: how long a buyer who got nothing waited for that answer.</li>
      <li>Errors: the share of requests that failed or timed out.</li>
      <li>Oversell: the most units held or sold beyond the stock at any moment, from the checker&apos;s replay of the WAL.</li>
      <li>
        Unsold: units left when the drop ended. Stuck: units neither sold, held nor back in stock. It counts on the stock being whole, so it doesn't apply to a
        run that oversold, and naive has none.
      </li>
      <li>Earlier lost: of the buyers who arrived before a winner, the share who got nothing.</li>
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

export default function ResultsPage() {
  const results = committedResults()
  const sessions = [...results.e1a, ...results.e1b, ...results.e1b20k, ...results.e3]
  const e1bCells = cellsOf(results.e1b)
  const e3Cells = cellsOf(results.e3)
  const faultFree = (cell: Cell) =>
    cell.fault === 'postgres-slowed'
      ? e3Cells.find((other) => other.approach === cell.approach && other.fault === null && other.proxied)
      : e1bCells.find((other) => other.approach === cell.approach && other.burst === cell.burst && other.role === 'cell')
  const faulted = e3Cells.filter((cell) => cell.fault !== null).sort((a, b) => order(a) - order(b))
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
          The commit floor, the <code>fsync</code>s a second this disk can do, fell from about 500 to about 300 between 2026-11-05 and 2026-11-07, after the WSL
          VM restarted, and it never came back. Everything below ran after that. The older series (<code>e1a</code>, <code>e1b</code>, <code>e1b-20k</code>,{' '}
          <code>e1b-naive</code>) stay in the repo, but they aren&apos;t put next to these.
        </p>
      </section>

      <section>
        <h2>Capacity without the room</h2>
        <p>Each approach at a constant purchase rate, stepped from 100 to 3,200 a second.</p>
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
              </tr>
            </thead>
            <tbody>
              {capacitiesOf(results.e1a)
                .sort((a, b) => approaches.indexOf(a.approach) - approaches.indexOf(b.approach) || a.connections - b.connections)
                .map((capacity) => (
                  <tr key={`${capacity.approach} ${String(capacity.connections)}`}>
                    <td>
                      <code>{capacity.approach}</code>
                    </td>
                    <td>{capacity.connections}</td>
                    <td>{capacity.sessions}</td>
                    <td>
                      {capacity.sustainedNothing === capacity.sessions ? 'under 100' : <Measured spread={capacity.sustained} format={plain} />}
                      {capacity.sustainedNothing > 0 && capacity.sustainedNothing < capacity.sessions && (
                        <small>under 100 in {capacity.sustainedNothing}</small>
                      )}
                    </td>
                    <td>
                      <Measured spread={capacity.ceiling} format={plain} />
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </Scroll>
        <ul className="muted">
          <li>Sustained: the highest rate it kept up with p99 under 100 ms, no errors and at least 95% of the offered rate achieved.</li>
          <li>Ceiling: the most purchases a second it achieved at any step.</li>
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
          The unsampled twin is a <code>redis</code> run without the slot sampler, so its numbers show what the sampling costs. A probe runs once, isn&apos;t
          part of the series and is shown whether or not it was usable.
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
                <th>Winners p99, ms</th>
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
                      <Measured spread={cell.soldOutMs} format={ms} />
                    </td>
                    <td>
                      <Measured spread={baseline?.soldOutMs} format={ms} />
                    </td>
                    <td>
                      <Measured spread={cell.winnersP99Ms} format={ms} />
                    </td>
                    <td>
                      <Measured spread={baseline?.winnersP99Ms} format={ms} />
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
          <li>Verdict: runs where the checker found nothing wrong after the fault.</li>
        </ul>
      </section>

      {results.campaigns.map((campaign) => (
        <section key={campaign.date}>
          <h2>Random faults, {campaign.runs.length} runs</h2>
          <p>
            Each run drew an approach, a fault and the moment to inject it at random, from <code>bench/results/campaign/{campaign.date}</code> at{' '}
            {short(campaign.commit)}. {campaign.runs.filter((run) => run.wrong > 0).length} of them ended with a wrong verdict.
          </p>
          <Scroll>
            <table>
              <thead>
                <tr>
                  <th>Approach</th>
                  <th className="text">Fault</th>
                  <th>Runs</th>
                  <th>Wrong</th>
                  <th className="text">Where the fault landed</th>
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
                    <td className="text landed">
                      {[...kind.landed]
                        .sort(([, a], [, b]) => b - a)
                        .map(([path, runs]) => `${path} ${String(runs)}`)
                        .join(', ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
          <p className="muted">
            Where the fault landed: how many of the runs saw each case, so a run can count in more than one, and the worker is killed twice in a run.
          </p>
        </section>
      ))}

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
          <li>The proof of work on a phone, which the three above wait for, since the simulated buyers solve it at a phone&apos;s speed.</li>
          <li>How late expiry is: how long after its deadline a hold goes back to stock, with the sweeper every 50, 200 and 1,000 ms.</li>
        </ul>
      </section>
    </main>
  )
}
