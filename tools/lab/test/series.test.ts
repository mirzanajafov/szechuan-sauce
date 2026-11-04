import { fields } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import { readSummaries } from '../src/output.ts'
import { clockReference, pastSession } from '../src/session/rules.ts'
import { capacityPlan, databaseConnectionsOf, type Plan } from '../src/runs.ts'
import { cellOrder, type Series, series } from '../src/session/series.ts'

function planned(name: string): Series {
  const found = series.get(name)
  if (!found) throw new Error(`there is no series ${name}`)
  return found
}

describe('the series', () => {
  it.each(['e1b', 'e1b-20k'])("give every cell of %s its clock from the series' committed first session", (name) => {
    const past = readSummaries(name, 'session-').map(pastSession)
    const cells = planned(name).blocks.flat()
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
    const cells = planned('e1b').blocks.flat()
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
    expect(naive.blocks.flat()).toEqual(
      [20, 1, 4].flatMap((databaseConnections) =>
        [2500, 5000, 10_000].map((burst) => ({ kind: 'drop', approach: 'naive', burst, stock: 1000, databaseConnections })),
      ),
    )
  })

  describe('e1a', () => {
    const e1a = planned('e1a')
    const rates = [100, 200, 400, 800, 1600, 3200]
    const lines = ['update 20', 'for_update 20', 'optimistic 20', 'update 8', 'update 64']
    const lineOf = (plan: Plan) => `${plan.approach} ${String(databaseConnectionsOf(plan))}`
    const rateOf = (plan: Plan) => (plan.kind === 'capacity' ? plan.rate : 0)
    const orders = [0, 1, 2].map((stood) => cellOrder(e1a, stood))

    it('holds update at 1,600 as its anchor, the lowest step past the plateau the exploratory cells found', () => {
      expect(e1a.anchor).toEqual(capacityPlan('update', 1600))
    })

    it('runs every line at every step from 100 to 3,200, with no early stop', () => {
      expect(e1a.blocks.flat()).toHaveLength(30)
      expect(new Set(e1a.blocks.flat().map((plan) => `${lineOf(plan)} ${String(rateOf(plan))}`)).size).toBe(30)
    })

    it('runs the five lines of a step back to back, so a comparison at one rate is minutes apart', () => {
      for (const order of orders) {
        for (let start = 0; start < 30; start += 5) expect(new Set(order.slice(start, start + 5).map(rateOf)).size).toBe(1)
      }
    })

    it('puts every rate once in each third of the evening over three sessions', () => {
      const thirds = orders.map((order) => [0, 10, 20].map((start) => order.slice(start, start + 10).map(rateOf)))
      for (const rate of rates) {
        expect([0, 1, 2].map((third) => thirds.filter((session) => session[third]?.includes(rate)).length)).toEqual([1, 1, 1])
      }
    })

    it('comes back to the first order of steps after three sessions, with the lines turned by three', () => {
      const fourth = cellOrder(e1a, 3)
      expect(fourth.map(rateOf)).toEqual(cellOrder(e1a, 0).map(rateOf))
      expect(fourth.slice(0, 5).map(lineOf)).toEqual(['update 8', 'update 64', 'update 20', 'for_update 20', 'optimistic 20'])
    })

    it('turns the lines inside every step, so no line has the same place in its step in all three sessions', () => {
      for (const rate of rates) {
        const places = orders.map((order) => order.filter((plan) => rateOf(plan) === rate).map(lineOf))
        for (const line of lines) expect(new Set(places.map((block) => block.indexOf(line))).size).toBe(3)
      }
    })
  })
})
