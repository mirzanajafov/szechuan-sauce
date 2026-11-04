import { describe, expect, it } from 'vitest'
import { readSummaries } from '../src/output.ts'
import { clockReference, pastSession } from '../src/session/rules.ts'
import { type Series, series } from '../src/session/series.ts'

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

  it("hold e1b-naive's anchor to e1b, and run naive at 1, 4 and 20 database connections at e1b's bursts on one API", () => {
    const naive = planned('e1b-naive')
    expect(naive.anchorFrom).toBe('e1b')
    expect(naive.anchor).toEqual(planned('e1b').anchor)
    expect(naive.cells).toEqual(
      [1, 4, 20].flatMap((databaseConnections) =>
        [2500, 5000, 10_000].map((burst) => ({ kind: 'drop', approach: 'naive', burst, stock: 1000, databaseConnections })),
      ),
    )
  })
})
