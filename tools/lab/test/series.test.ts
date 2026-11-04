import { fields } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import { readSummaries } from '../src/output.ts'
import { clockReference, pastSession } from '../src/session/rules.ts'
import { cellOrder, type Series, series } from '../src/session/series.ts'

function planned(name: string): Series {
  const found = series.get(name)
  if (!found) throw new Error(`there is no series ${name}`)
  return found
}

describe('the series', () => {
  it.each(['e1b', 'e1b-20k'])("give every cell of %s its clock from the series' committed first session", (name) => {
    const past = readSummaries(name, 'session-').map(pastSession)
    const { cells } = planned(name)
    expect(cells.map((plan) => clockReference(past, 'cell', plan, 150)?.from)).toEqual(cells.map(() => 'the same cell in session 1'))
  })

  it.each(['e1b', 'e1b-20k'])('keep turning %s one cell further along per session that stood, in the order its committed sessions ran', (name) => {
    const sessions = readSummaries(name, 'session-')
      .map((summary) => ({ past: pastSession(summary), runs: fields(summary)?.runs }))
      .sort((a, b) => a.past.session - b.past.session)
    let stood = 0
    for (const { past, runs } of sessions) {
      const cells = (Array.isArray(runs) ? runs : []).map(fields).filter((run, index) => (run?.role === undefined ? index > 0 : run.role === 'cell'))
      const ran = cells.map((run) => run?.plan)
      expect(ran).toEqual(cellOrder(planned(name), stood).slice(0, ran.length))
      if (past.stood) stood += 1
    }
  })

  it('come back to the first order once every cell has had its turn first', () => {
    const { cells } = planned('e1b')
    expect(cellOrder(planned('e1b'), cells.length)).toEqual(cells)
  })

  it("put each of e1b-naive's pools once in each third of the evening over three sessions, so the evening's position can't pass for the pool's effect", () => {
    const pools = (stood: number) => cellOrder(planned('e1b-naive'), stood).map((plan) => (plan.kind === 'drop' ? plan.databaseConnections : undefined))
    const thirds = [0, 1, 2].map((stood) => [0, 3, 6].map((start) => [...new Set(pools(stood).slice(start, start + 3))]))
    expect(thirds).toEqual([
      [[20], [1], [4]],
      [[1], [4], [20]],
      [[4], [20], [1]],
    ])
  })

  it("judge e1b-naive's anchor against its own sessions, on today's API, and run naive at 20, the control, first in its first session", () => {
    const naive = planned('e1b-naive')
    expect(naive.anchorFrom).toBeUndefined()
    expect(naive.anchor).toEqual(planned('e1b').anchor)
    expect(naive.cells).toEqual(
      [20, 1, 4].flatMap((databaseConnections) =>
        [2500, 5000, 10_000].map((burst) => ({ kind: 'drop', approach: 'naive', burst, stock: 1000, databaseConnections })),
      ),
    )
  })
})
