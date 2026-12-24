import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fields } from '@szechuan/contracts'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { Run } from '../src/pow-samples.ts'
import {
  baselineOf,
  capacitiesOf,
  type CellName,
  cellsOf,
  commitOf,
  earlierCommitsOf,
  expiryCellsOf,
  faultFreeIn,
  faultKindsOf,
  type FixedBug,
  holdsAgainst,
  inEpoch,
  phoneCostsOf,
  sameSetupIn,
  scriptCostOf,
  scriptRunsOf,
  seriesSetupOf,
  sessionsAt,
  setupKeyOf,
  setupsBeforeFixes,
  soldOutBeforeTheFault,
  spreadOf,
  sweepSetupOf,
  unsoldOf,
  validityOf,
} from '../src/results.ts'
import { readResults, type Session } from '../src/server/results-files.ts'
import { aDropRun, aFleetRun, anE5Run, anExpiry, aRoomRun, aSession } from './builders.ts'

const committed = join(import.meta.dirname, '..', '..', '..', 'bench', 'results')

const committedText = (path: string) => readFileSync(join(committed, path), 'utf8')

function resultsFolderWith(series: string, summary: string, name = 'session-1'): string {
  const root = mkdtempSync(join(tmpdir(), 'szechuan-results-'))
  onTestFinished(() => {
    rmSync(root, { recursive: true })
  })
  for (const folder of ['e0', 'e1a-all', 'e1b-all', 'e1b-all-20k', 'e3', 'e2', 'e3-room', 'e4', 'e4-early', 'e5', 'e6', 'campaign'])
    mkdirSync(join(root, folder, '2026-11-17'), { recursive: true })
  writeFileSync(join(root, series, '2026-11-17', `${name}.json`), summary)
  return root
}

describe('the results reader', () => {
  it('reads at least one summary for every series the page shows, each from its own folder', () => {
    const { e0, e1a, e1b, e1b20k, e3, e2, e3Room, e4, e4Early, e5, phones, e6, campaigns } = readResults(committed)

    expect([e0, e1a, e1b, e1b20k, e3, e2, e3Room, e4, e4Early, e5, phones, e6, campaigns].map((series) => series.length)).not.toContain(0)
  })

  it('reads the epoch a summary names, and epoch 1 for a summary written before the lab named one', () => {
    const { e0, e2 } = readResults(committed)
    const epochOf = (runs: readonly { date: string; name: string; epoch: number }[], date: string, name: string) =>
      runs.find((run) => run.date === date && run.name === name)?.epoch

    expect([epochOf(e2, '2026-12-04', 'session-8'), epochOf(e2, '2026-12-11', 'session-13'), epochOf(e2, '2026-12-14', 'session-16')]).toEqual([1, 1, 2])
    expect([epochOf(e0, '2026-12-12', 'e0-11'), epochOf(e0, '2026-12-12', 'e0-12')]).toEqual([1, 2])
  })

  it('marks a session traced when its settings name a trace, and untraced when they name none or have no field for one', () => {
    const traced = (date: string, name: string) => readResults(committed).e2.find((session) => session.date === date && session.name === name)?.traced

    expect([traced('2026-12-04', 'session-8'), traced('2026-12-14', 'session-16'), traced('2026-12-14', 'session-17')]).toEqual([false, false, true])
  })

  it("reads how early the fleet's buying accounts press, and 0 for a fleet that presses from the start", () => {
    const session = readResults(committed).e4Early.find(({ date, name }) => date === '2026-12-23' && name === 'session-2')

    expect(session?.drops.flatMap(({ fleet }) => (fleet ? [[fleet.addresses, fleet.swarmLeadMs]] : []))).toEqual([
      [20, 150],
      [1000, 150],
    ])
  })

  it("gives the committed E5 run's work and rates, and the phone's passes as the /pow page wrote them", () => {
    const { e5, phones } = readResults(committed)

    expect(e5.map((run) => [run.commit.slice(0, 7), run.passes, run.difficulty, run.joinsCosted])).toEqual([['cf30f49', true, 18, 1000]])
    expect(e5[0]?.challengeHashes).toHaveLength(100)
    expect(Math.round(e5[0]?.opensslPCore ?? 0)).toBe(7_175_615)
    expect(phones.map(({ model }) => model)).toEqual(['iPhone 16 Pro'])
    expect(phones[0]?.runs.map(({ difficulty, results }) => `${String(difficulty)} bits, ${String(results.length)} solves`)).toEqual([
      '14 bits, 100 solves',
      '18 bits, 20 solves',
    ])
  })

  it("refuses a phone pass the /pow page didn't finish, so a run cut short never stands for the phone", () => {
    const lines = ['device: a phone', 'run: 18 bits, 8 sub-puzzles a challenge, 1 of 20 solved, still running', 'ms,hashes', '900.0,2000000']
    const root = resultsFolderWith('e5', JSON.stringify({ model: 'a phone', commit: 'abc', passes: { '?n=20': lines } }), 'phone-1')

    expect(() => readResults(root)).toThrow("has no complete run in the /pow page's text at passes.?n=20")
  })

  it('refuses a file in the e5 folder that is neither an E5 run nor a phone, rather than leave it unread', () => {
    const root = resultsFolderWith('e5', '{}', 'e5-notes')

    expect(() => readResults(root)).toThrow('e5-notes.json is neither an e5 nor a phone summary')
  })

  it("gives a known E2 run's room as its summary has it, and no fleet", () => {
    const session = readResults(committed).e2.find(({ date, name }) => date === '2026-11-30' && name === 'session-2')
    const run = session?.drops.find((drop) => drop.approach === 'update' && drop.room?.share === 0.8)

    expect(run?.room).toEqual({
      share: 0.8,
      rate: 160,
      earlyShare: 0.5,
      lineOrder: 'lottery',
      humans: 11_000,
      joined: 11_000,
      admitted: 1063,
      admissionP50Ms: 4083.388671875,
      admissionP99Ms: 17418.972412109375,
      lineInversions: 0,
    })
    expect(run?.fleet).toBeUndefined()
  })

  it("gives a known E4 run's fleet as its summary has it, with the line order it ran in", () => {
    const session = readResults(committed).e4.find(({ date, name }) => date === '2026-11-30' && name === 'session-1')
    const run = session?.drops.find((drop) => drop.fleet?.addresses === 1000 && drop.room?.lineOrder === 'arrival')

    expect(run?.fleet).toEqual({ addresses: 1000, swarmLeadMs: 0, limits: true, proofOfWork: true, units: 0.998, holds: 0.99800796812749, hammerUnits: 0 })
    expect(run?.room).toMatchObject({ lineOrder: 'arrival', joined: 9810 })
  })

  it('reads when an E3-room fault was planned to land, and none for the slowed Postgres, which runs on a window of its own', () => {
    const session = readResults(committed).e3Room.find(({ date, name }) => date === '2026-11-30' && name === 'session-1')
    const update = session?.drops.filter((drop) => drop.approach === 'update')

    expect(update?.find((drop) => drop.fault === 'api-killed')?.faultAtMs).toBe(8000)
    expect(update?.find((drop) => drop.fault === 'postgres-slowed')?.faultAtMs).toBeNull()
  })

  it('refuses a fault planned at more than one time, so a run with two kills never joins the runs with one', () => {
    const summary = committedText('e3-room/2026-11-30/session-1.json').replaceAll(/"faultAtMs": \[\s*8000\s*\]/g, '"faultAtMs": [8000, 12000]')

    expect(() => readResults(resultsFolderWith('e3-room', summary))).toThrow(/no single fault time at plan\.faultAtMs/)
  })

  it('refuses a room run without its admissions, so a renamed field fails the build', () => {
    const summary = committedText('e2/2026-11-30/session-2.json').replaceAll('"admitted":', '"renamedAdmitted":')

    expect(() => readResults(resultsFolderWith('e2', summary))).toThrow(/has no number at metrics\.room\.admitted/)
  })

  it("refuses a fleet run without the fleet's share of the units, so a renamed field fails the build", () => {
    const summary = committedText('e4/2026-11-30/session-1.json').replaceAll('"orders":', '"renamedOrders":')

    expect(() => readResults(resultsFolderWith('e4', summary))).toThrow(/has no number at metrics\.bots\.orders/)
  })

  it('refuses a line order it has no name for', () => {
    const summary = committedText('e4/2026-11-30/session-1.json').replace('"lineOrder": "arrival"', '"lineOrder": "by height"')

    expect(() => readResults(resultsFolderWith('e4', summary))).toThrow(/no line order at plan\.lineOrder/)
  })

  it("gives a known session's numbers as its summary has them", () => {
    const session = readResults(committed).e1b.find(({ date, name }) => date === '2026-11-17' && name === 'session-1')

    expect(session).toMatchObject({ stop: null, floors: { selectP50Ms: 0.043, emptyEndpointP50Ms: 0.195243 } })
    expect(session?.runs).toHaveLength(23)
    expect(session?.drops.find((run) => run.approach === 'update' && run.burst === 10_000 && run.role === 'cell')).toEqual({
      approach: 'update',
      burst: 10_000,
      stock: 1000,
      fault: null,
      faultAtMs: null,
      proxied: false,
      role: 'cell',
      used: true,
      asExpected: true,
      maxOversell: 0,
      unsold: 0,
      stuck: 0,
      soldOutMs: 4283,
      holdP50Ms: 2043.46337890625,
      holdP99Ms: 4164.428955078125,
      soldOutAnswerP50Ms: 10.930419921875,
      errorShare: 0,
      earlierLoserShare: 0.8528015194681862,
    })
  })

  it("gives a known E6 run's expiry as its summary has it, and none for its anchors", () => {
    const session = readResults(committed).e6.find(({ date, name }) => date === '2026-11-29' && name === 'session-1')

    expect(session?.drops.map(({ role, expiry }) => [role, expiry?.sweepTickMs])).toEqual([
      ['anchor', undefined],
      ['cell', 50],
      ['cell', 200],
      ['cell', 1000],
      ['closing anchor', undefined],
    ])
    expect(session?.drops[1]?.expiry).toEqual({
      sweepTickMs: 50,
      holds: 55,
      latenessP50Ms: 19.189,
      latenessP99Ms: 167.919,
      busyShares: [0.09329742588478211, 0.083313340970865],
    })
  })

  it('refuses a used E6 run whose expiry has no lateness, so a renamed field fails the build', () => {
    const summary = committedText('e6/2026-11-29/session-1.json').replace('"lateness":', '"renamedLateness":')

    expect(() => readResults(resultsFolderWith('e6', summary))).toThrow(/has no number at expiry\.lateness\.count/)
  })

  it('reads an E6 run that was not used without an expiry, since the lab writes none for a failed attempt', () => {
    const summary: unknown = JSON.parse(committedText('e6/2026-11-29/session-1.json'), (_, value: unknown) => {
      const run = fields(value)
      const attempts = run?.attempts
      return fields(run?.plan)?.sweepTickMs === 50 && Array.isArray(attempts)
        ? { ...run, used: false, attempts: attempts.map((attempt: unknown) => ({ ...fields(attempt), expiry: undefined })) }
        : value
    })
    const cells = readResults(resultsFolderWith('e6', JSON.stringify(summary))).e6[0]?.drops.filter(({ role }) => role === 'cell')

    expect(cells?.map(({ used, expiry }) => [used, expiry?.sweepTickMs])).toEqual([
      [false, undefined],
      [true, 200],
      [true, 1000],
    ])
  })

  it("reads why a session was sent back from its anchor's drift", () => {
    const session = readResults(committed).e1b.find(({ date, name }) => date === '2026-11-17' && name === 'session-3')

    expect(session?.stop).toEqual({ by: 'anchor', moves: [{ measure: 'timeToSellOutMs', percent: -10.3, from: "e1b-all's first session" }] })
  })

  it('refuses a summary without a field the page shows, naming the file and the field', () => {
    const root = resultsFolderWith('e1b-all', JSON.stringify({ commit: '97de3a2', stoppedBy: null, environment: {}, runs: [] }))

    expect(() => readResults(root)).toThrow(/session-1\.json has no string at environment\.cpu/)
  })

  it('refuses a missing field that may only be null, so a renamed one fails the build', () => {
    const summary = committedText('e1b-all/2026-11-17/session-1.json').replaceAll('"timeToSellOutMs":', '"renamedTimeToSellOutMs":')

    expect(() => readResults(resultsFolderWith('e1b-all', summary))).toThrow(/has no number at metrics\.timeToSellOutMs/)
  })

  it('reads a session whose capacities are null as one that produced none', () => {
    const summary: unknown = JSON.parse(committedText('e1a-all/2026-11-17/session-1.json'))
    const root = resultsFolderWith('e1a-all', JSON.stringify({ ...fields(summary), capacities: null, probes: null }))

    expect(readResults(root).e1a[0]).toMatchObject({ capacities: [], capacityProbes: [] })
  })

  it("refuses an anchor's drift in a form it can't put into words", () => {
    const summary = committedText('e1b-all/2026-11-17/session-3.json').replace("timeToSellOutMs moved -10.3% from e1b-all's", 'timeToSellOutMs drifted')

    expect(() => readResults(resultsFolderWith('e1b-all', summary))).toThrow(/no anchor drift in a form the page knows at drift\.0/)
  })

  it('refuses a fault it has no name for', () => {
    const summary = { commit: '9744372', paths: {}, lines: [{ kind: { approach: 'update', fault: 'disk-full' }, wrong: [], paths: [] }] }

    expect(() => readResults(resultsFolderWith('campaign', JSON.stringify(summary)))).toThrow(/no fault at kind\.fault/)
  })

  it("refuses a campaign run whose case isn't among the summary's cases", () => {
    const summary = {
      commit: '9744372',
      paths: { 'update api-killed': { 'in the sell-out': 1 } },
      lines: [{ kind: { approach: 'update', fault: 'api-killed' }, wrong: [], paths: ['in the sell-out', 'while the moon was full'] }],
    }

    expect(() => readResults(resultsFolderWith('campaign', JSON.stringify(summary)))).toThrow(/paths listed under paths\.update api-killed at lines\.0\.paths/)
  })
})

describe('the medians', () => {
  it('take the middle value and the range', () => {
    expect(spreadOf([5, 1, 3])).toEqual({ median: 3, min: 1, max: 5 })
  })

  it('average the two middle values of an even count', () => {
    expect(spreadOf([4, 1, 3, 2])).toEqual({ median: 2.5, min: 1, max: 4 })
  })

  it('give nothing for no values', () => {
    expect(spreadOf([])).toBeUndefined()
  })
})

describe('the cells', () => {
  it('count only the runs a session that stood used, and never an anchor', () => {
    const sessions = [
      aSession({
        drops: [aDropRun({ soldOutMs: 3000 }), aDropRun({ used: false, soldOutMs: 9000 }), aDropRun({ role: 'anchor', soldOutMs: 5000 })],
      }),
      aSession({ name: 'session-2', stop: { by: 'something else', reason: 'the API stopped' }, drops: [aDropRun({ soldOutMs: 7000 })] }),
    ]

    expect(cellsOf(sessions)).toMatchObject([{ approach: 'update', role: 'cell', runs: 1, soldOutMs: { median: 3000, min: 3000, max: 3000 } }])
  })

  it('keep each burst, fault and role apart', () => {
    const cells = cellsOf([
      aSession({
        drops: [
          aDropRun({ burst: 2500 }),
          aDropRun({ burst: 10_000 }),
          aDropRun({ fault: 'api-killed' }),
          aDropRun({ fault: 'postgres-slowed', proxied: true }),
          aDropRun({ proxied: true }),
          aDropRun({ approach: 'redis', role: 'unsampled twin' }),
        ],
      }),
    ])

    expect(cells).toHaveLength(6)
  })

  it('show a probe on its own whether or not it was usable, with how many were', () => {
    const cells = cellsOf([
      aSession({ drops: [aDropRun({ approach: 'queue', burst: 20_000, role: 'probe', used: false, holdP99Ms: 8000 })] }),
      aSession({ name: 'session-2', drops: [aDropRun({ approach: 'queue', burst: 20_000, role: 'probe', holdP99Ms: 6000 })] }),
    ])

    expect(cells).toMatchObject([{ approach: 'queue', role: 'probe', runs: 2, used: 1, holdP99Ms: { median: 7000 } }])
  })

  it('leave out a percentile a run has no value for', () => {
    const cells = cellsOf([aSession({ drops: [aDropRun({ soldOutAnswerP50Ms: null }), aDropRun({ soldOutAnswerP50Ms: 12 })] })])

    expect(cells).toMatchObject([{ runs: 2, soldOutAnswerP50Ms: { median: 12, min: 12, max: 12 } }])
  })

  it('give no unsold or stuck count for a run that oversold, since both assume the stock is whole', () => {
    const cells = cellsOf([aSession({ drops: [aDropRun({ approach: 'naive', maxOversell: 1132, unsold: 929, stuck: -1877 })] })])

    expect(cells).toMatchObject([{ approach: 'naive', maxOversell: { median: 1132 }, unsold: undefined, stuck: undefined }])
  })

  it('keep each admission share, line order and fleet setup apart, and give the room and the fleet over the runs of each', () => {
    const cells = cellsOf([
      aSession({
        drops: [
          aDropRun({ room: aRoomRun({ admitted: 1060 }) }),
          aDropRun({ room: aRoomRun({ admitted: 1070 }) }),
          aDropRun({ room: aRoomRun({ share: 0.5, rate: 100 }) }),
          aDropRun({ room: aRoomRun(), fleet: aFleetRun({ units: 0.36 }) }),
          aDropRun({ room: aRoomRun(), fleet: aFleetRun({ units: 0.38 }) }),
          aDropRun({ room: aRoomRun({ lineOrder: 'arrival' }), fleet: aFleetRun() }),
          aDropRun({ room: aRoomRun(), fleet: aFleetRun({ addresses: 20 }) }),
          aDropRun({ fleet: aFleetRun({ swarmLeadMs: 150 }) }),
          aDropRun({ fleet: aFleetRun({ limits: false, proofOfWork: false }) }),
        ],
      }),
    ])

    expect(cells).toHaveLength(7)
    expect(cells[0]).toMatchObject({ runs: 2, room: { share: 0.8, rate: 160, admitted: { median: 1065, min: 1060, max: 1070 } }, fleet: undefined })
    expect(cells[2]).toMatchObject({ runs: 2, fleet: { addresses: 1000, units: { median: 0.37 } } })
    expect(cells.at(-2)).toMatchObject({ room: undefined, fleet: { swarmLeadMs: 150 } })
    expect(cells.at(-1)).toMatchObject({ room: undefined, fleet: { limits: false, proofOfWork: false } })
  })

  it('fail the build for sessions of two epochs, so a cell never pools runs held to different baselines', () => {
    expect(() => cellsOf([aSession(), aSession({ name: 'session-2', epoch: 2 })])).toThrow(
      'the results page never pools two epochs, and these sessions ran in epochs 1 and 2',
    )
  })
})

describe("a series' sessions in one epoch", () => {
  it('are the sessions that name it, sent back or not', () => {
    const second = aSession({ name: 'session-16', epoch: 2 })
    const sentBack = aSession({ name: 'session-19', epoch: 2, stop: { by: 'something else', reason: 'the API stopped' } })

    expect(inEpoch([aSession(), second, sentBack], 2)).toEqual([second, sentBack])
  })
})

describe('the sessions a section leaves unread', () => {
  const fixes = [
    { fix: '#128', commit: '93fc10f', note: 'final too early' },
    { fix: '#135', commit: '93fc10f', note: 'redis counted twice' },
  ]
  const at = (commit: string, name: string, stop: Session['stop'] = null) => aSession({ name, commit, stop })
  const sentBack = { by: 'something else' as const, reason: 'the API stopped' }

  it('are grouped by commit, each with the fixes that commit ran before, or none where every session was sent back', () => {
    const read = [at('31acbca24a70aa4354e6993823418ff198b51ba9', 'session-8')]
    const all = [
      at('93fc10fcd63e906210e916aac4c13928e757ebc2', 'session-1'),
      at('93fc10fcd63e906210e916aac4c13928e757ebc2', 'session-2', sentBack),
      ...read,
      at('6b773a9dc58fc0b46e3f8b9bb1c7f7a0f1d2e3c4', 'session-13', sentBack),
    ]

    expect(earlierCommitsOf(all, read, fixes)).toEqual([
      { commit: '93fc10f', sessions: 2, fixes },
      { commit: '6b773a9', sessions: 1, fixes: [] },
    ])
  })

  it('fail the build for a commit with a session that stood and no fix named, since the page would have no reason to leave it out', () => {
    const read = [at('31acbca24a70aa4354e6993823418ff198b51ba9', 'session-8')]

    expect(() => earlierCommitsOf([at('6b773a9dc58fc0b46e3f8b9bb1c7f7a0f1d2e3c4', 'session-13'), ...read], read, fixes)).toThrow(
      "a session at 6b773a9 stood and the results page doesn't read it, and it names no fix that session ran before",
    )
  })
})

describe('the baseline of a cell', () => {
  it('is the cell with the same setup and no fault, share and fleet included, so a run at another share never stands in', () => {
    const cells = cellsOf([
      aSession({
        drops: [
          aDropRun({ room: aRoomRun({ share: 0.5, rate: 100 }), soldOutMs: 24_000 }),
          aDropRun({ room: aRoomRun(), soldOutMs: 10_000 }),
          aDropRun({ room: aRoomRun(), fault: 'api-killed', faultAtMs: 8000, soldOutMs: 9000 }),
        ],
      }),
    ])
    const killed = cells.find((cell) => cell.fault === 'api-killed')

    expect(killed && faultFreeIn(cells, killed)?.soldOutMs?.median).toBe(10_000)
  })

  it('finds the same setup without the room in another series when the room is taken off it', () => {
    const withRoom = cellsOf([aSession({ drops: [aDropRun({ room: aRoomRun() })] })])
    const without = cellsOf([aSession({ drops: [aDropRun({ burst: 2500 }), aDropRun({ soldOutMs: 4100 })] })])
    const [cell] = withRoom

    expect(cell && sameSetupIn(without, { ...cell, room: undefined })?.soldOutMs?.median).toBe(4100)
  })
})

describe('the faults that landed after the sell-out', () => {
  it('are the cells whose every run sold out before the fault was due, kills as well as Redis faults, named cell by cell', () => {
    const cells = cellsOf([
      aSession({
        drops: [
          aDropRun({ approach: 'queue', fault: 'api-killed', faultAtMs: 8000, soldOutMs: 4900 }),
          aDropRun({ approach: 'queue', fault: 'postgres-slowed', proxied: true, soldOutMs: 5000 }),
          aDropRun({ approach: 'queue', fault: 'redis-wiped', faultAtMs: 8000, soldOutMs: 4800 }),
          aDropRun({ approach: 'queue', fault: 'redis-wiped', faultAtMs: 8000, soldOutMs: 5100 }),
          aDropRun({ approach: 'redis', fault: 'redis-wiped', faultAtMs: 8000, soldOutMs: 7000 }),
          aDropRun({ approach: 'redis', fault: 'redis-wiped', faultAtMs: 8000, soldOutMs: 40_000 }),
          aDropRun({ approach: 'redis', fault: 'redis-killed', faultAtMs: 8000, soldOutMs: null }),
        ],
      }),
    ])

    expect(soldOutBeforeTheFault(cells).map(({ approach, fault }) => `${approach} ${String(fault)}`)).toEqual(['queue api-killed', 'queue redis-wiped'])
  })
})

describe('the units left unsold', () => {
  const killed: FixedBug = { fix: '#128', commit: '97de3a2', cells: ['update api-killed no room no limits'], note: 'a note on the kill' }

  it('are counted by commit and cell over the counted runs of the sessions that stood, leaving out a run that oversold, with the fix naming the cell', () => {
    const sessions = [
      aSession({
        drops: [
          aDropRun({ fault: 'api-killed', faultAtMs: 8000, unsold: 1 }),
          aDropRun({ fault: 'api-killed', faultAtMs: 8000, unsold: 2 }),
          aDropRun({ fault: 'api-killed', faultAtMs: 8000, unsold: 3, used: false }),
          aDropRun({ approach: 'naive', maxOversell: 1100, unsold: 960 }),
          aDropRun({ role: 'anchor', unsold: 4 }),
          aDropRun(),
        ],
      }),
    ]

    expect(unsoldOf(sessions, [killed])).toEqual([
      { cell: 'update api-killed no room no limits', approach: 'update', fault: 'api-killed', runs: 2, most: 2, fixed: killed },
    ])
  })

  it('name a fleet run by its limits and its room, so a fix for the drop without the room leaves the one with it unexplained', () => {
    const limits: FixedBug = { fix: '#133', commit: '97de3a2', cells: ['update no fault no room limits'], note: 'a note on the limits' }
    const withRoom = [aSession({ drops: [aDropRun({ fleet: aFleetRun(), room: aRoomRun(), unsold: 1 })] })]

    expect(unsoldOf([aSession({ drops: [aDropRun({ fleet: aFleetRun(), unsold: 1 })] })], [limits])).toEqual([
      { cell: 'update no fault no room limits', approach: 'update', fault: null, runs: 1, most: 1, fixed: limits },
    ])
    expect(() => unsoldOf(withRoom, [limits])).toThrow(
      'a run of 97de3a2 update no fault room limits ended with units unsold, and the results page names no fix for it',
    )
  })

  it('fail the build for a cell no fix names, even at a commit where another cell has one', () => {
    const sessions = [aSession({ drops: [aDropRun({ fault: 'redis-wiped', faultAtMs: 8000, unsold: 1 })] })]

    expect(() => unsoldOf(sessions, [killed])).toThrow(
      'a run of 97de3a2 update redis-wiped no room no limits ended with units unsold, and the results page names no fix for it',
    )
  })
})

describe('the rows run before a fix', () => {
  const fixAt = (commit: string, cell: CellName): FixedBug => ({ fix: '#135', commit, cells: [cell], note: 'a note' })

  it('are every setup of the cells a fix names at its commit, fleet setups included, each with its fix', () => {
    const wiped = aDropRun({ approach: 'redis', fault: 'redis-wiped', faultAtMs: 8000 })
    const killed = aDropRun({ approach: 'redis', fault: 'redis-killed', faultAtMs: 8000 })
    const fewAddresses = aDropRun({ fleet: aFleetRun({ addresses: 20 }) })
    const manyAddresses = aDropRun({ fleet: aFleetRun({ addresses: 1000 }) })
    const sessions = [
      aSession({
        drops: [
          wiped,
          killed,
          fewAddresses,
          manyAddresses,
          aDropRun({ fleet: aFleetRun(), room: aRoomRun() }),
          aDropRun({ fleet: aFleetRun({ limits: false }) }),
          aDropRun({ role: 'anchor' }),
        ],
      }),
    ]
    const redis: FixedBug = {
      fix: '#135',
      commit: '97de3a2',
      cells: ['redis redis-wiped no room no limits', 'redis redis-killed no room no limits'],
      note: 'a note on redis',
    }
    const limits: FixedBug = { fix: '#133', commit: '97de3a2', cells: ['update no fault no room limits'], note: 'a note on the limits' }

    expect(setupsBeforeFixes(sessions, [redis, limits])).toEqual(
      new Map([
        [setupKeyOf(wiped), redis],
        [setupKeyOf(killed), redis],
        [setupKeyOf(fewAddresses), limits],
        [setupKeyOf(manyAddresses), limits],
      ]),
    )
  })

  it("fail the build for a cell no session that stood ran at the fix's commit", () => {
    const sessions = [
      aSession({ drops: [aDropRun({ approach: 'redis', fault: 'redis-wiped', faultAtMs: 8000 })] }),
      aSession({
        name: 'session-2',
        stop: { by: 'something else', reason: 'the API stopped' },
        drops: [aDropRun({ approach: 'redis', fault: 'redis-killed', faultAtMs: 8000 })],
      }),
    ]

    expect(() => setupsBeforeFixes(sessions, [fixAt('97de3a2', 'redis redis-killed no room no limits')])).toThrow(
      'the results page marks 97de3a2 redis redis-killed no room no limits as before #135, and no session that stood ran it',
    )
    expect(() => setupsBeforeFixes(sessions, [fixAt('93fc10f', 'redis redis-wiped no room no limits')])).toThrow(
      'the results page marks 93fc10f redis redis-wiped no room no limits as before #135, and no session that stood ran it',
    )
  })

  it('fail the build once a session at another commit ran a marked setup again, since its runs would join the marked row', () => {
    const fixed = fixAt('93fc10f', 'redis no fault room no limits')
    const before = aSession({ commit: '93fc10fcd63e906210e916aac4c13928e757ebc2', drops: [aDropRun({ approach: 'redis', room: aRoomRun() })] })
    const otherShare = aDropRun({ approach: 'redis', room: aRoomRun({ share: 1 }) })
    const again = aSession({ name: 'session-2', drops: [aDropRun({ approach: 'redis', room: aRoomRun() })] })

    expect(setupsBeforeFixes([before, aSession({ name: 'session-2', drops: [otherShare] })], [fixed]).has(setupKeyOf(otherShare))).toBe(false)
    expect(() => setupsBeforeFixes([before, again], [fixed])).toThrow(
      'a session at 97de3a2 ran redis no fault room no limits again, and the results page marks it as before #135',
    )
  })
})

describe("a series' sessions at one commit", () => {
  const before = aSession({ commit: '93fc10fcd63e906210e916aac4c13928e757ebc2' })
  const after = aSession({ name: 'session-8', commit: '31acbca24a70aa4354e6993823418ff198b51ba9' })
  const sentBack = aSession({
    name: 'session-9',
    commit: '31acbca24a70aa4354e6993823418ff198b51ba9',
    stop: { by: 'something else', reason: 'the API stopped' },
  })

  it('are the sessions that ran at that commit, sent back or not, so a rerun never joins the runs it replaces', () => {
    expect(sessionsAt('E2', [before, after, sentBack], '31acbca')).toEqual([after, sentBack])
  })

  it('fail the build when the series has no session at that commit', () => {
    expect(() => sessionsAt('E2', [before], '31acbca')).toThrow('E2 has no session at 31acbca')
  })
})

describe("a series' one commit", () => {
  const at = (commit: string, name = 'session-1') => aSession({ name, commit })

  it('is the commit every session of the series ran at, sent back or not', () => {
    const sentBack = aSession({ name: 'session-2', stop: { by: 'something else', reason: 'the API stopped' } })

    expect(commitOf('E3-room', [aSession(), sentBack])).toBe('97de3a27270375d2705bd37da3fb33ca47aba11a')
  })

  it('fails the build when the series ran at more than one commit, naming each', () => {
    expect(() => commitOf('E3-room', [at('93fc10f'), at('31acbca', 'session-2')])).toThrow(
      'the results page needs E3-room to have run at one commit, and they have 2: 93fc10f and 31acbca',
    )
  })

  it('fails the build when the series has no session', () => {
    expect(() => commitOf('E3-room', [])).toThrow('the results page needs E3-room to have run at one commit, and they have 0')
  })
})

describe("a series' setup", () => {
  it('is the buyers and units every run shares, room or not, and the early share of its room runs, whatever the anchors ran', () => {
    const sessions = [aSession({ drops: [aDropRun({ role: 'anchor', burst: 2500 }), aDropRun({ room: aRoomRun() }), aDropRun({ fleet: aFleetRun() })] })]

    expect(seriesSetupOf('E4', sessions)).toEqual({ burst: 10_000, stock: 1000, earlyShare: 0.5 })
  })

  it('fails the build when a run without the room has other buyers or units, naming each count', () => {
    const sessions = [aSession({ drops: [aDropRun({ room: aRoomRun() }), aDropRun({ burst: 20_000, fleet: aFleetRun() })] })]

    expect(() => seriesSetupOf('E4', sessions)).toThrow(
      "E4's runs to share one count of buyers and units, and they have 2: 10000 buyers for 1000 units and 20000 buyers for 1000 units",
    )
  })

  it('fails the build when the room runs differ in their early share, naming each', () => {
    const sessions = [aSession({ drops: [aDropRun({ room: aRoomRun() }), aDropRun({ room: aRoomRun({ earlyShare: 0.3 }) })] })]

    expect(() => seriesSetupOf('E2', sessions)).toThrow("E2's room runs to share one early share, and they have 2: 0.5 of them early and 0.3 of them early")
  })

  it('fails the build when the series has no room run to read the early share from', () => {
    expect(() => seriesSetupOf('E3-room', [aSession()])).toThrow('they have 0')
  })
})

describe('the expiry cells', () => {
  it('group the expiries of the sessions that stood by sweep tick, in tick order, with the busy share over every worker of every run', () => {
    const sessions = [
      aSession({
        drops: [
          aDropRun({ expiry: anExpiry({ sweepTickMs: 1000, latenessP50Ms: 500 }) }),
          aDropRun({ expiry: anExpiry({ latenessP50Ms: 60, busyShares: [0.5, 0.25] }) }),
          aDropRun({ used: false }),
          aDropRun({ role: 'anchor' }),
        ],
      }),
      aSession({ name: 'session-2', drops: [aDropRun({ expiry: anExpiry({ latenessP50Ms: 90, busyShares: [0.75, 1] }) })] }),
      aSession({
        name: 'session-3',
        stop: { by: 'something else', reason: 'the API stopped' },
        drops: [aDropRun({ expiry: anExpiry({ latenessP50Ms: 400 }) })],
      }),
    ]

    expect(expiryCellsOf(sessions)).toMatchObject([
      { sweepTickMs: 200, runs: 2, latenessP50Ms: { median: 75, min: 60, max: 90 }, busyShare: { median: 0.625, min: 0.25, max: 1 } },
      { sweepTickMs: 1000, runs: 1, latenessP50Ms: { median: 500, min: 500, max: 500 } },
    ])
  })
})

describe('the sweep setup', () => {
  it('is the approach, buyers and units every swept run shares, whatever the anchors ran', () => {
    const sessions = [
      aSession({
        drops: [
          aDropRun({ approach: 'redis', burst: 2500, role: 'anchor' }),
          aDropRun({ expiry: anExpiry({ sweepTickMs: 50 }) }),
          aDropRun({ expiry: anExpiry() }),
        ],
      }),
    ]

    expect(sweepSetupOf(sessions)).toEqual({ approach: 'update', burst: 10_000, stock: 1000 })
  })

  it('fails the build when the swept runs differ, naming each setup', () => {
    const sessions = [aSession({ drops: [aDropRun({ expiry: anExpiry() }), aDropRun({ stock: 500, expiry: anExpiry({ sweepTickMs: 50 }) })] })]

    expect(() => sweepSetupOf(sessions)).toThrow('they have 2: update with 10000 buyers for 1000 units and update with 10000 buyers for 500 units')
  })

  it('fails the build when there is no swept run to read it from', () => {
    expect(() => sweepSetupOf([aSession()])).toThrow('they have 0')
  })
})

describe('the validity line', () => {
  it('counts runs only in the sessions that stood, keeps probes apart, and names each session sent back', () => {
    const stop = { by: 'anchor' as const, moves: [{ measure: 'timeToSellOutMs' as const, percent: -10.3, from: "e1b-all's first session" }] }
    const validity = validityOf([
      aSession({
        runs: [
          { role: 'anchor', used: true, notCounted: [] },
          { role: 'cell', used: true, notCounted: ["the generator's schedule lag was 36.6 ms at p99, at or over the 20 ms limit"] },
          { role: 'probe', used: false, notCounted: ["the generator's schedule lag was 24.9 ms at p99, at or over the 20 ms limit"] },
        ],
      }),
      aSession({ name: 'session-2', stop, runs: [{ role: 'anchor', used: true, notCounted: [] }] }),
    ])

    expect(validity).toEqual({
      sessions: 2,
      stopped: [{ name: 'session-2', stop }],
      runs: 2,
      used: 2,
      notCounted: ["the generator's schedule lag was 36.6 ms at p99, at or over the 20 ms limit"],
      probes: 1,
    })
  })

  it("names the epoch's own baseline for an opening anchor's moves, and keeps a closing anchor's moves from its opening", () => {
    const opening = { by: 'anchor' as const, moves: [{ measure: 'winnersPurchaseP50Ms' as const, percent: 17.5, from: "e2's first session" }] }
    const closing = { by: 'closing anchor' as const, moves: [{ measure: 'timeToSellOutMs' as const, percent: -10.4, from: 'the opening anchor' }] }
    const validity = validityOf(
      [aSession({ name: 'session-21', epoch: 2, stop: opening }), aSession({ name: 'session-1', epoch: 2, stop: closing })],
      "E2's session 16",
    )

    expect(validity.stopped).toEqual([
      { name: 'session-21', stop: { ...opening, moves: [{ ...opening.moves[0], from: "this epoch's baseline, E2's session 16" }] } },
      { name: 'session-1', stop: closing },
    ])
  })

  it("fails the build when a second-epoch session sent back by its opening anchor has no baseline named, since the lab's first session reads as the first epoch's", () => {
    const stop = { by: 'anchor' as const, moves: [{ measure: 'winnersPurchaseP50Ms' as const, percent: 17.5, from: "e2's first session" }] }

    expect(() => validityOf([aSession({ epoch: 2, stop })])).toThrow("a session sent back in epoch 2 needs that epoch's baseline named")
    expect(validityOf([aSession({ stop })]).stopped).toEqual([{ name: 'session-1', stop }])
  })

  it('names no first-epoch session in a committed second-epoch line', () => {
    const { e2, e4Early } = readResults(committed)
    const second = inEpoch(e2, 2)
    const baseline = baselineOf('E2', second)
    const froms = [...validityOf(second, baseline).stopped, ...validityOf(e4Early, baseline).stopped].flatMap(({ stop }) =>
      'moves' in stop ? stop.moves.map(({ from }) => from) : [],
    )

    expect(baseline).toBe("E2's session 16")
    expect(new Set(froms)).toEqual(new Set(["this epoch's baseline, E2's session 16", 'the opening anchor']))
  })
})

describe('the early fleet against its prediction', () => {
  const prediction = [
    { addresses: 20, lowPercent: 6, highPercent: 8 },
    { addresses: 1000, lowPercent: 20, highPercent: 40 },
  ]

  it('sets the committed holds against the prediction written before the first early run, one run at 20 addresses under it', () => {
    const read = holdsAgainst(cellsOf(readResults(committed).e4Early), prediction).map(({ addresses, holds, under, over }) => ({
      addresses,
      percent: [holds.min, holds.max].map((value) => Math.round(value * 1000) / 10),
      under,
      over,
    }))

    expect(read).toEqual([
      { addresses: 20, percent: [5.7, 7.5], under: true, over: false },
      { addresses: 1000, percent: [32, 37.6], under: false, over: false },
    ])
  })

  it('marks a run over the prediction', () => {
    const cells = cellsOf([
      aSession({ drops: [aDropRun({ fleet: aFleetRun({ addresses: 20, holds: 0.07 }) }), aDropRun({ fleet: aFleetRun({ addresses: 20, holds: 0.09 }) })] }),
    ])

    expect(holdsAgainst(cells, prediction.slice(0, 1))).toMatchObject([{ under: false, over: true }])
  })

  it('fails the build when no cell has the addresses a prediction names', () => {
    expect(() => holdsAgainst([], prediction)).toThrow('the results page has no fleet holds with 20 addresses to set against the prediction')
  })
})

describe("a series' baseline", () => {
  it('is its first session that stood untraced', () => {
    const sentBack = aSession({ name: 'session-13', stop: { by: 'something else', reason: 'the API stopped' } })
    const traced = aSession({ name: 'session-14', traced: true })

    expect(baselineOf('E2', [sentBack, traced, aSession({ name: 'session-16' }), aSession({ name: 'session-17' })])).toBe("E2's session 16")
  })

  it('fails the build when no untraced session stood', () => {
    expect(() => baselineOf('E2', [aSession({ traced: true })])).toThrow('E2 has no untraced session that stood, so the results page has no baseline to name')
  })
})

describe('the capacity lines', () => {
  it("join each line's probes and leave a line without probes without", () => {
    const sessions = [1, 2].map((session) =>
      aSession({
        name: `session-${String(session)}`,
        capacities: [
          { approach: 'redis', connections: 20, sustained: 1600, ceiling: 3200 + session },
          { approach: 'update', connections: 20, sustained: 200, ceiling: 247 },
        ],
        capacityProbes: [{ approach: 'redis', connections: 20, offered: 6400, achieved: 3400 + session * 100, used: true }],
      }),
    )

    expect(capacitiesOf(sessions)).toMatchObject([
      { approach: 'redis', sessions: 2, ceiling: { median: 3201.5 }, probe: { runs: 2, offered: 6400, achieved: { median: 3550, min: 3500, max: 3600 } } },
      { approach: 'update', sessions: 2, probe: undefined },
    ])
  })
})

describe('the fault campaign', () => {
  it("counts each case once per run in the summary's order, zeros included, with the landings apart from what came of them", () => {
    const kinds = faultKindsOf({
      date: '2026-11-18',
      commit: '9744372',
      cases: new Map([['queue worker-killed', ['in the sell-out', 'after the sell-out', 'while settling', 'taken over before the restart']]]),
      runs: [
        { approach: 'queue', fault: 'worker-killed', wrong: 0, paths: ['in the sell-out', 'in the sell-out', 'taken over before the restart'] },
        { approach: 'queue', fault: 'worker-killed', wrong: 1, paths: ['in the sell-out', 'after the sell-out'] },
      ],
    })

    expect(kinds).toEqual([
      {
        approach: 'queue',
        fault: 'worker-killed',
        runs: 2,
        wrong: 1,
        landed: [
          ['in the sell-out', 2],
          ['after the sell-out', 1],
          ['while settling', 0],
        ],
        outcomes: [['taken over before the restart', 1]],
      },
    ])
  })
})

describe('what the proof of work costs', () => {
  it("is each real solve's hashes at the solver's rate, with a p99 only from as many solves as the /pow page gives one for", () => {
    expect(scriptCostOf(anE5Run({ challengeHashes: [3_000_000, 2_000_000] }), 10_000_000)).toEqual({
      difficulty: 18,
      solves: 2,
      hashesPerSecond: 10_000_000,
      p50Ms: 200,
      p99Ms: undefined,
    })
  })

  it('costs the script from the E5 runs that passed their checks, keeps the failed ones to name, and fails the build when none passed', () => {
    const passed = anE5Run()
    const failed = anE5Run({ name: 'e5-2', passes: false })

    expect(scriptRunsOf([passed, failed])).toEqual({ passed: [passed], failed: [failed] })
    expect(() => scriptRunsOf([failed])).toThrow('no run in bench/results/e5 passed its checks, so the results page has no script to cost')
  })

  it("times a phone's top pass as it ran and scales an easier pass up to it at that pass's own rate", () => {
    const pass = (difficulty: number, results: Run['results']): Run => ({ device: 'phone', difficulty, asked: 100, status: { name: 'complete' }, results })
    const phone = {
      name: 'phone-1',
      date: '2026-11-30',
      commit: 'abc',
      model: 'a phone',
      runs: [
        pass(14, [
          { ms: 50, hashes: 100_000 },
          { ms: 150, hashes: 300_000 },
        ]),
        pass(18, [{ ms: 1000, hashes: 2_000_000 }]),
      ],
    }

    expect(phoneCostsOf(phone)).toEqual([
      { difficulty: 18, solves: 2, hashesPerSecond: 2_000_000, p50Ms: 800, p99Ms: undefined, scaledFrom: 14 },
      { difficulty: 18, solves: 1, hashesPerSecond: 2_000_000, p50Ms: 1000, p99Ms: undefined, scaledFrom: undefined },
    ])
  })

  it('gives the committed phone the solve times the generator draws from: 982 and 2,023 ms scaled from 14 bits, 893 ms measured at 18', () => {
    const [phone] = readResults(committed).phones
    const costs = phone === undefined ? [] : phoneCostsOf(phone)

    expect(costs.map(({ p50Ms, p99Ms }) => [Math.round(p50Ms), p99Ms === undefined ? undefined : Math.round(p99Ms)])).toEqual([
      [982, 2023],
      [893, undefined],
    ])
  })
})
