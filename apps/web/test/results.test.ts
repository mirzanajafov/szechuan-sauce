import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { cellsOf, faultKindsOf, spreadOf, validityOf } from '../src/results.ts'
import { readResults } from '../src/server/results-files.ts'
import { aDropRun, aSession } from './builders.ts'

const committed = join(import.meta.dirname, '..', '..', '..', 'bench', 'results')

function resultsFolderWith(series: string, summary: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'szechuan-results-'))
  onTestFinished(() => {
    rmSync(root, { recursive: true })
  })
  for (const folder of ['e0', 'e1a-all', 'e1b-all', 'e1b-all-20k', 'e3', 'campaign']) mkdirSync(join(root, folder, '2026-11-17'), { recursive: true })
  writeFileSync(join(root, series, '2026-11-17', 'session-1.json'), JSON.stringify(summary))
  return root
}

describe('the results reader', () => {
  it('reads every summary committed in bench/results', () => {
    const { e0, e1a, e1b, e1b20k, e3, campaigns } = readResults(committed)

    expect([e0, e1a, e1b, e1b20k, e3, campaigns].map((series) => series.length)).not.toContain(0)
  })

  it("gives a known session's numbers as its summary has them", () => {
    const session = readResults(committed).e1b.find(({ date, name }) => date === '2026-11-17' && name === 'session-1')

    expect(session).toMatchObject({ stoppedBy: null, runs: 23, used: 23, floors: { selectP50Ms: 0.043, emptyEndpointP50Ms: 0.195243 } })
    expect(session?.drops.find((run) => run.approach === 'update' && run.burst === 10_000 && run.role === 'cell')).toEqual({
      approach: 'update',
      burst: 10_000,
      fault: null,
      proxied: false,
      role: 'cell',
      used: true,
      asExpected: true,
      maxOversell: 0,
      unsold: 0,
      stuck: 0,
      soldOutMs: 4283,
      winnersP50Ms: 2043.46337890625,
      winnersP99Ms: 4164.428955078125,
      toldNoP50Ms: 10.930419921875,
      errorShare: 0,
      earlierLoserShare: 0.8528015194681862,
    })
  })

  it('refuses a summary without a field the page shows, naming the file and the field', () => {
    const root = resultsFolderWith('e1b-all', { commit: '97de3a2', stoppedBy: null, environment: {}, runs: [] })

    expect(() => readResults(root)).toThrow(/session-1\.json has no string at environment\.cpu/)
  })

  it('refuses a fault it has no name for', () => {
    const root = resultsFolderWith('campaign', { commit: '9744372', lines: [{ kind: { approach: 'update', fault: 'disk-full' }, wrong: [], paths: [] }] })

    expect(() => readResults(root)).toThrow(/no fault at kind\.fault/)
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
      aSession({ name: 'session-2', stoppedBy: 'the anchor moved 11%', drops: [aDropRun({ soldOutMs: 7000 })] }),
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

  it('show a probe on its own whether or not it was usable', () => {
    const cells = cellsOf([aSession({ drops: [aDropRun({ approach: 'queue', burst: 20_000, role: 'probe', used: false, winnersP99Ms: 8000 })] })])

    expect(cells).toMatchObject([{ approach: 'queue', role: 'probe', runs: 1, winnersP99Ms: { median: 8000 } }])
  })

  it('give no stuck count for a run that oversold, since the count assumes the stock is whole', () => {
    const cells = cellsOf([aSession({ drops: [aDropRun({ approach: 'naive', maxOversell: 1132, stuck: -1877 })] })])

    expect(cells).toMatchObject([{ approach: 'naive', maxOversell: { median: 1132 }, stuck: undefined }])
  })

  it('leave out a percentile a run has no value for', () => {
    const cells = cellsOf([aSession({ drops: [aDropRun({ toldNoP50Ms: null }), aDropRun({ toldNoP50Ms: 12 })] })])

    expect(cells).toMatchObject([{ runs: 2, toldNoP50Ms: { median: 12, min: 12, max: 12 } }])
  })
})

describe('the validity line', () => {
  it('names each session sent back and every attempt that was not counted', () => {
    const validity = validityOf([
      aSession({ runs: 23, used: 23, notCounted: ["the generator's schedule lag was 36.6 ms at p99, at or over the 20 ms limit"] }),
      aSession({ name: 'session-2', stoppedBy: 'the anchor moved 10.3%', runs: 1, used: 1 }),
    ])

    expect(validity).toEqual({
      sessions: 2,
      stopped: [{ name: 'session-2', reason: 'the anchor moved 10.3%' }],
      runs: 24,
      used: 24,
      notCounted: ["the generator's schedule lag was 36.6 ms at p99, at or over the 20 ms limit"],
    })
  })
})

describe('the fault campaign', () => {
  it('counts where a fault landed once per run, even when both kills landed there', () => {
    const kinds = faultKindsOf({
      date: '2026-11-18',
      commit: '9744372',
      runs: [
        { approach: 'queue', fault: 'worker-killed', wrong: 0, paths: ['in the sell-out', 'in the sell-out'] },
        { approach: 'queue', fault: 'worker-killed', wrong: 1, paths: ['in the sell-out', 'after the sell-out'] },
      ],
    })

    expect(kinds).toEqual([
      {
        approach: 'queue',
        fault: 'worker-killed',
        runs: 2,
        wrong: 1,
        landed: new Map([
          ['in the sell-out', 2],
          ['after the sell-out', 1],
        ]),
      },
    ])
  })
})
