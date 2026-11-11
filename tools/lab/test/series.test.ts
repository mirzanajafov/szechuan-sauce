import { fields } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import { readSummaries } from '../src/output.ts'
import { clockReference, pastSession } from '../src/session/rules.ts'
import { approaches, capacityPlan, databaseConnectionsOf, type Plan } from '../src/runs.ts'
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

describe("step 14's series", () => {
  const rates = [100, 200, 400, 800, 1600, 3200]
  const lineOf = (plan: Plan) => `${plan.approach} ${String(databaseConnectionsOf(plan))}`
  const rateOf = (plan: Plan) => (plan.kind === 'capacity' ? plan.rate : 0)
  const burstOf = (plan: Plan) => (plan.kind === 'drop' ? plan.burst : 0)
  const probes = [6400, 12_800].flatMap((rate) => [capacityPlan('redis', rate), capacityPlan('queue', rate)])

  it.each(['e1b-all', 'e1b-all-20k', 'e1a-redis-queue', 'e1a-all'])('run every cell of %s once a session, in every session', (name) => {
    const { blocks, probes: tail = [] } = planned(name)
    const cells = [...blocks.flat(), ...tail].map((plan) => JSON.stringify(plan)).sort()
    for (const stood of [0, 1, 2])
      expect(
        cellOrder(planned(name), stood)
          .map((plan) => JSON.stringify(plan))
          .sort(),
      ).toEqual(cells)
  })

  it('runs all six approaches in e1b-all at 2,500, 5,000 and 10,000, judged against its own anchor, so the whole comparison is on one floor', () => {
    const all = planned('e1b-all')
    expect(all.anchorFrom).toBeUndefined()
    expect(all.anchor).toEqual(planned('e1b').anchor)
    expect(all.blocks.flat().map((plan) => `${plan.approach} ${String(burstOf(plan))}`)).toEqual(
      approaches.flatMap((approach) => [2500, 5000, 10_000].map((burst) => `${approach} ${String(burst)}`)),
    )
  })

  it("runs all six approaches in e1b-all-20k at 20,000, held to e1b-all's anchor", () => {
    const larger = planned('e1b-all-20k')
    expect(larger.anchorFrom).toBe('e1b-all')
    expect(larger.blocks.flat().map((plan) => `${plan.approach} ${String(burstOf(plan))}`)).toEqual(approaches.map((approach) => `${approach} 20000`))
  })

  describe.each([
    ['e1a-redis-queue', 'e1a', ['update 20', 'redis 20', 'queue 20']],
    ['e1a-all', undefined, ['update 20', 'for_update 20', 'optimistic 20', 'update 8', 'update 64', 'redis 20', 'queue 20']],
  ])('%s', (name, anchorFrom, lines) => {
    const capacity = planned(name)
    const orders = [0, 1, 2].map((stood) => cellOrder(capacity, stood))
    const steps = rates.length * lines.length

    it(`holds update at 1,600 as its anchor, judged against ${anchorFrom ?? 'its own sessions'}`, () => {
      expect(capacity.anchor).toEqual(planned('e1a').anchor)
      expect(capacity.anchorFrom).toBe(anchorFrom)
    })

    it('runs its lines back to back at every step from 100 to 3,200', () => {
      for (const order of orders) {
        for (let start = 0; start < steps; start += lines.length) {
          const block = order.slice(start, start + lines.length)
          expect(new Set(block.map(rateOf)).size).toBe(1)
          expect(block.map(lineOf).sort()).toEqual([...lines].sort())
        }
      }
    })

    it('puts every step once in each third of the ladder over three sessions', () => {
      const span = steps / 3
      const thirds = orders.map((order) => [0, span, 2 * span].map((start) => order.slice(start, start + span).map(rateOf)))
      for (const rate of rates) {
        expect([0, 1, 2].map((third) => thirds.filter((session) => session[third]?.includes(rate)).length)).toEqual([1, 1, 1])
      }
    })

    it('turns the lines inside every step, so no line has the same place in its step in all three sessions', () => {
      for (const rate of rates) {
        const places = orders.map((order) => order.filter((plan) => rateOf(plan) === rate).map(lineOf))
        for (const line of lines) expect(new Set(places.map((block) => block.indexOf(line))).size).toBe(Math.min(3, lines.length))
      }
    })

    it('probes redis and queue at 6,400 and 12,800 after the ladder, so the six steps keep their place in the evening', () => {
      for (const order of orders)
        expect(
          order
            .slice(steps)
            .map((plan) => JSON.stringify(plan))
            .sort(),
        ).toEqual(probes.map((plan) => JSON.stringify(plan)).sort())
    })
  })
})
