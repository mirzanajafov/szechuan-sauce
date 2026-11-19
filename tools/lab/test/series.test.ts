import { fields } from '@szechuan/contracts'
import { phoneSolveTimes, scriptSolveTimes } from '@szechuan/loadgen'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { faultTimesMs } from '../src/injection.ts'
import { killsOf } from '../src/kills.ts'
import { readSummaries } from '../src/output.ts'
import { isRedisRestart } from '../src/redis-restarts.ts'
import { clockReference, pastSession } from '../src/session/rules.ts'
import {
  approaches,
  capacityPlan,
  databaseConnectionsOf,
  dropPlan,
  earlyShareRefusal,
  lineOrderRefusal,
  type Plan,
  postgresApproaches,
  type UnmutatedPlan,
  unsampledRedisDrop,
} from '../src/runs.ts'
import { cellOrder, plansOf, probeOrder, roomRefusal, type Series, series } from '../src/session/series.ts'

const measured = { measured: true, device: 'a test phone', samplesMs: [900] } as const

function blocksOf(series: Series): Plan[][] {
  if ('blocks' in series) return series.blocks
  const [order = []] = series.orders
  return [...Map.groupBy(order, (plan) => plan.approach).values()]
}

function planned(name: string): Series {
  const found = series.get(name)
  if (!found) throw new Error(`there is no series ${name}`)
  return found
}

describe('the series', () => {
  it.each(['e1b', 'e1b-20k'])("give every cell of %s its clock from the series' committed first session", (name) => {
    const past = readSummaries(name, 'session-').map(pastSession)
    const cells = blocksOf(planned(name)).flat()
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
    const cells = blocksOf(planned('e1b')).flat()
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
    expect(blocksOf(naive).flat()).toEqual(
      [20, 1, 4].flatMap((databaseConnections) =>
        [2500, 5000, 10_000].map((burst) => ({ kind: 'drop', approach: 'naive', burst, stock: 1000, databaseConnections })),
      ),
    )
  })

  const rates = [100, 200, 400, 800, 1600, 3200]
  const e1aLines = ['update 20', 'for_update 20', 'optimistic 20', 'update 8', 'update 64']
  const lineOf = (plan: Plan) => `${plan.approach} ${String(databaseConnectionsOf(plan))}`
  const rateOf = (plan: Plan) => (plan.kind === 'capacity' ? plan.rate : 0)

  describe.each([
    ['e1a', e1aLines],
    ['e1a-all', [...e1aLines, 'redis 20', 'queue 20']],
  ])('%s', (name, lines) => {
    const ladder = planned(name)
    const cells = rates.length * lines.length
    const third = cells / 3
    const orders = [0, 1, 2].map((stood) => cellOrder(ladder, stood))

    it('holds update at 1,600 as its anchor, judged against its own sessions, the lowest step past the plateau the exploratory cells found', () => {
      expect(ladder.anchor).toEqual(capacityPlan('update', 1600))
      expect(ladder.anchorFrom).toBeUndefined()
    })

    it('runs every line at every step from 100 to 3,200, with no early stop', () => {
      expect(blocksOf(ladder).flat()).toHaveLength(cells)
      expect(
        new Set(
          blocksOf(ladder)
            .flat()
            .map((plan) => `${lineOf(plan)} ${String(rateOf(plan))}`),
        ).size,
      ).toBe(cells)
    })

    it("runs a step's lines back to back, so a comparison at one rate is minutes apart", () => {
      for (const order of orders) {
        for (let start = 0; start < cells; start += lines.length) expect(new Set(order.slice(start, start + lines.length).map(rateOf)).size).toBe(1)
      }
    })

    it('puts every rate once in each third of the evening over three sessions', () => {
      const thirds = orders.map((order) => [0, third, 2 * third].map((start) => order.slice(start, start + third).map(rateOf)))
      for (const rate of rates) {
        expect([0, 1, 2].map((part) => thirds.filter((session) => session[part]?.includes(rate)).length)).toEqual([1, 1, 1])
      }
    })

    it('comes back to the first order of steps after three sessions, with the lines turned by three', () => {
      const fourth = cellOrder(ladder, 3)
      expect(fourth.map(rateOf)).toEqual(cellOrder(ladder, 0).map(rateOf))
      expect(fourth.slice(0, lines.length).map(lineOf)).toEqual([...lines.slice(3), ...lines.slice(0, 3)])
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
  const sorted = (plans: readonly Plan[]) => plans.map((plan) => JSON.stringify(plan)).sort()
  const burstOf = (plan: Plan) => (plan.kind === 'drop' ? plan.burst : 0)

  it.each(['e1b-all', 'e1b-all-20k', 'e1a-all', 'e3'])('run every cell of %s once a session, in every session', (name) => {
    for (const stood of [0, 1, 2]) expect(sorted(cellOrder(planned(name), stood))).toEqual(sorted(blocksOf(planned(name)).flat()))
  })

  it('runs all six approaches in e1b-all at 2,500, 5,000 and 10,000, judged against its own anchor, so the whole comparison is on one floor', () => {
    const all = planned('e1b-all')
    expect(all.anchorFrom).toBeUndefined()
    expect(all.anchor).toEqual(planned('e1b').anchor)
    expect(blocksOf(all).map(([plan]) => (plan ? `${plan.approach} ${String(burstOf(plan))}` : 'empty'))).toEqual(
      approaches.flatMap((approach) => [2500, 5000, 10_000].map((burst) => `${approach} ${String(burst)}`)),
    )
  })

  it("runs e1b-all's redis at 10,000 with and without the slot sampler as ABBA, then BAAB the next session, side by side", () => {
    const [a, b] = [dropPlan('redis', 10_000, 1000), unsampledRedisDrop(10_000, 1000)]
    const all = planned('e1b-all')
    expect(blocksOf(all).filter((block) => block.length > 1)).toEqual([[a, b, b, a]])
    const placed = [0, 1, 2].map((stood) => cellOrder(all, stood).filter((plan) => plan.approach === 'redis' && burstOf(plan) === 10_000))
    expect(placed).toEqual([
      [a, b, b, a],
      [b, a, a, b],
      [a, b, b, a],
    ])
    for (const stood of [0, 1, 2]) {
      const order = cellOrder(all, stood)
      const at = order.findIndex((plan) => plan.approach === 'redis' && burstOf(plan) === 10_000)
      expect(order.slice(at, at + 4).every((plan) => plan.approach === 'redis' && burstOf(plan) === 10_000)).toBe(true)
    }
  })

  it("puts each of e1b-all's approaches in one third of the evening's blocks per session, and in each third once over three sessions", () => {
    const all = planned('e1b-all')
    const blockOf = (plan: Plan) => blocksOf(all).findIndex((block) => block.some((cell) => JSON.stringify(cell) === JSON.stringify(plan)))
    const blockOrder = (stood: number) => [...new Set(cellOrder(all, stood).map(blockOf))]
    const thirdsOf = (stood: number, approach: string) => [
      ...new Set(
        blockOrder(stood).flatMap((block, place) => (blocksOf(all)[block]?.[0]?.approach === approach ? [Math.floor((place * 3) / blocksOf(all).length)] : [])),
      ),
    ]
    for (const approach of approaches) expect([0, 1, 2].flatMap((stood) => thirdsOf(stood, approach)).sort()).toEqual([0, 1, 2])
  })

  it("runs the four Postgres approaches in e1b-all-20k at 20,000, held to e1b-all's anchor, and probes redis and queue there apart from them, turning which goes first", () => {
    const larger = planned('e1b-all-20k')
    expect(larger.anchorFrom).toBe('e1b-all')
    expect(
      blocksOf(larger)
        .flat()
        .map((plan) => `${plan.approach} ${String(burstOf(plan))}`),
    ).toEqual(postgresApproaches.map((approach) => `${approach} 20000`))
    expect([0, 1].map((stood) => probeOrder(larger, stood))).toEqual([
      [dropPlan('redis', 20_000, 1000), dropPlan('queue', 20_000, 1000)],
      [dropPlan('queue', 20_000, 1000), dropPlan('redis', 20_000, 1000)],
    ])
  })

  it('probes redis and queue at 6,400 in e1a-all apart from its ladder, turning which goes first, and probes nothing outside e1a-all and e1b-all-20k', () => {
    const all = planned('e1a-all')
    expect([0, 1].map((stood) => probeOrder(all, stood))).toEqual([
      [capacityPlan('redis', 6400), capacityPlan('queue', 6400)],
      [capacityPlan('queue', 6400), capacityPlan('redis', 6400)],
    ])
    expect(cellOrder(all, 0).some((plan) => plan.kind === 'capacity' && plan.rate === 6400)).toBe(false)
    for (const [name, other] of series) {
      if (name === 'e1a-all' || name === 'e1b-all-20k') continue
      for (const stood of [0, 1, 2]) expect(probeOrder(other, stood)).toEqual([])
    }
  })
})

describe('a series', () => {
  it('has turned blocks or fixed orders, never both, no turns beside its orders, and never a plan with a bot mutant', () => {
    expectTypeOf<{ anchor: UnmutatedPlan; orders: UnmutatedPlan[][] }>().toExtend<Series>()
    expectTypeOf<{ anchor: UnmutatedPlan; blocks: UnmutatedPlan[][]; blockTurn: number }>().toExtend<Series>()
    expectTypeOf<{ anchor: UnmutatedPlan; blocks: UnmutatedPlan[][]; orders: UnmutatedPlan[][] }>().not.toExtend<Series>()
    expectTypeOf<{ anchor: UnmutatedPlan; orders: UnmutatedPlan[][]; blockTurn: number }>().not.toExtend<Series>()
    expectTypeOf<{ anchor: UnmutatedPlan; orders: Plan[][] }>().not.toExtend<Series>()
  })

  it('refuses a room session while the solve times are the placeholder, which is e2, e3-room and e4 among the series', () => {
    const roomed = { anchor: dropPlan('update', 2500, 1000), blocks: [[{ ...dropPlan('update', 10_000, 1000), admissionRate: 800 }]], blockTurn: 0 }

    expect(roomRefusal('a room series', plansOf(roomed), phoneSolveTimes, scriptSolveTimes)).toMatch(/placeholder/)
    expect(roomRefusal('a room series', plansOf(roomed), measured, scriptSolveTimes)).toBeUndefined()
    expect(
      [...series].filter(([name, planned]) => roomRefusal(name, plansOf(planned), phoneSolveTimes, scriptSolveTimes) !== undefined).map(([name]) => name),
    ).toEqual(['e2', 'e3-room', 'e4'])
  })

  it("refuses a room session with the fleet while the script's solve times are the placeholder too, since its swarm solves at a script's speed", () => {
    const fleeted: Series = {
      anchor: dropPlan('update', 2500, 1000),
      blocks: [[{ ...dropPlan('update', 10_000, 1000), admissionRate: 800, fleet: { addresses: 20 } }]],
    }

    expect(roomRefusal('a fleet series', plansOf(fleeted), measured, scriptSolveTimes)).toMatch(/placeholder/)
    expect(roomRefusal('a fleet series', plansOf(fleeted), measured, measured)).toBeUndefined()
  })
})

describe('e2', () => {
  const e2 = planned('e2')
  const orders = [0, 1, 2, 3, 4].map((stood) => cellOrder(e2, stood))
  const atShare = (order: Plan[], share: number) => order.filter((plan) => plan.kind === 'drop' && plan.admissionShare === share)

  it("is held to e1b-all's anchor, a drop without the room, and runs every cell at 10,000 buyers and 1,000 units with a share of capacity, never a rate, and half its humans before the start", () => {
    expect(e2.anchorFrom).toBe('e1b-all')
    expect(e2.anchor).toEqual(dropPlan('update', 10_000, 1000))
    for (const plan of orders.flat()) {
      expect(plan).toMatchObject({ kind: 'drop', burst: 10_000, stock: 1000, earlyShare: 0.5 })
      expect(plan.kind === 'drop' && plan.admissionRate).toBe(undefined)
    }
  })

  it('runs the six approaches at 0.8 once in each of its five sessions, turned one place per session, so no approach runs first twice', () => {
    expect(
      orders.map((order) =>
        atShare(order, 0.8)
          .map(({ approach }) => approach)
          .toSorted(),
      ),
    ).toEqual(orders.map(() => [...approaches].toSorted()))
    expect(orders.map((order) => order[0]?.approach)).toEqual(['naive', 'update', 'for_update', 'optimistic', 'redis'])
  })

  it("runs update's sweep at 0.5, 1.0 and 1.5 in its first three sessions only, one in each third, each share in each third once, 39 cells in all", () => {
    const sweepPlaces = orders.map((order) =>
      order.flatMap((plan, index) =>
        plan.kind === 'drop' && plan.admissionShare !== 0.8 ? [[plan.approach, plan.admissionShare, Math.floor(index / 3)]] : [],
      ),
    )

    expect(sweepPlaces.slice(3)).toEqual([[], []])
    for (const places of sweepPlaces.slice(0, 3))
      expect(places.map(([approach, , third]) => [approach, third])).toEqual([
        ['update', 0],
        ['update', 1],
        ['update', 2],
      ])
    for (const third of [0, 1, 2]) {
      expect(
        sweepPlaces
          .slice(0, 3)
          .map((places) => places[third]?.[1])
          .toSorted(),
      ).toEqual([0.5, 1, 1.5])
    }
    expect(orders.flat()).toHaveLength(39)
  })
})

describe('e6', () => {
  const e6 = planned('e6')
  const orders = [0, 1, 2].map((stood) => cellOrder(e6, stood))

  it("runs update at 10,000 buyers and 1,000 units at a sweep of 50, 200 and 1,000 ms, held to e1b-all's anchor, which keeps the default sweep", () => {
    expect(e6.anchorFrom).toBe('e1b-all')
    expect(e6.anchor).toEqual(dropPlan('update', 10_000, 1000))
    for (const order of orders)
      expect(order.map((plan) => plan.kind === 'drop' && plan.sweepTickMs).toSorted((a, b) => Number(a) - Number(b))).toEqual([50, 200, 1000])
    for (const plan of orders.flat()) expect(plan).toMatchObject({ kind: 'drop', approach: 'update', burst: 10_000, stock: 1000 })
  })

  it('runs each sweep first in one of its three sessions', () => {
    expect(orders.map((order) => order[0]?.kind === 'drop' && order[0].sweepTickMs)).toEqual([50, 200, 1000])
  })
})

describe('e3-room', () => {
  const e3Room = planned('e3-room')
  const orders = [0, 1, 2].map((stood) => cellOrder(e3Room, stood))
  const faultOf = (plan: Plan) => (plan.kind === 'drop' ? [plan.fault ?? 'none', plan.proxied === true ? 'proxied' : 'direct'].join(' ') : 'capacity')

  it("is held to e1b-all's anchor, a drop without the room, and runs every cell at 10,000 buyers and 1,000 units with the room at 0.8 of capacity", () => {
    expect(e3Room.anchorFrom).toBe('e1b-all')
    expect(e3Room.anchor).toEqual(dropPlan('update', 10_000, 1000))
    for (const plan of orders.flat()) expect(plan).toMatchObject({ kind: 'drop', burst: 10_000, stock: 1000, admissionShare: 0.8, earlyShare: 0.5 })
  })

  it("runs update's and queue's API kill, slowed Postgres after its proxied baseline, tail loss and wipe, redis's four restarts and naive's fault-free control, 15 runs a session and 45 in all", () => {
    for (const order of orders) {
      expect(
        order
          .filter(({ approach }) => approach === 'redis')
          .map(faultOf)
          .toSorted(),
      ).toEqual(['redis-killed direct', 'redis-restarted direct', 'redis-tail-lost direct', 'redis-wiped direct'])
      for (const approach of ['update', 'queue'] as const) {
        expect(
          order
            .filter((plan) => plan.approach === approach)
            .map(faultOf)
            .toSorted(),
        ).toEqual(['api-killed direct', 'none proxied', 'postgres-slowed proxied', 'redis-tail-lost direct', 'redis-wiped direct'])
      }
    }
    for (const order of orders) expect(order.filter(({ approach }) => approach === 'naive').map(faultOf)).toEqual(['none direct'])
    expect(orders.flat()).toHaveLength(45)
  })

  it('lands its kills and Redis faults 8 s after the start, once the room admits and has saved its cursor, and keeps the slowdown at its planned window', () => {
    for (const plan of orders.flat()) {
      if (plan.kind !== 'drop' || plan.fault === undefined || plan.fault === 'postgres-slowed') expect(plan).not.toHaveProperty('faultAtMs')
      else expect(plan.faultAtMs).toEqual([8000])
    }
  })

  it("puts each approach's block's centre in each third of the evening once over its three sessions", () => {
    const thirdOf = (order: Plan[], approach: string) => {
      const places = order.flatMap((plan, index) => (plan.approach === approach ? [index] : []))
      const centre = places.reduce((sum, place) => sum + place, 0) / places.length
      return Math.floor((centre / order.length) * 3)
    }

    for (const approach of ['update', 'queue', 'redis', 'naive']) expect(orders.map((order) => thirdOf(order, approach)).toSorted()).toEqual([0, 1, 2])
  })

  it('keeps every proxied baseline right before its slowed run, and turns the rows so no row runs first in its block in all three sessions', () => {
    for (const order of orders) {
      order.forEach((plan, index) => {
        if (faultOf(plan) === 'postgres-slowed proxied')
          expect([faultOf(order[index - 1] ?? plan), order[index - 1]?.approach]).toEqual(['none proxied', plan.approach])
      })
    }
    for (const approach of ['update', 'queue', 'redis']) {
      const firsts = orders.map((order) => faultOf(order.find((plan) => plan.approach === approach) ?? e3Room.anchor))
      expect(new Set(firsts).size).toBe(3)
    }
  })
})

describe('e3', () => {
  const e3 = planned('e3')
  const rowOf = (plan: Plan) =>
    plan.kind === 'drop' ? `${plan.approach} ${String(plan.burst)} ${plan.fault ?? (plan.proxied ? 'proxied' : 'undisturbed')}` : 'capacity'
  const killedAndSlowed = (approach: string) => [
    `${approach} 10000 api-killed`,
    `${approach} 10000 worker-killed`,
    `${approach} 10000 proxied`,
    `${approach} 10000 postgres-slowed`,
  ]

  it("is held to e1b-all's anchor, whose fault-free runs at 10,000 are its other side", () => {
    expect(e3.anchorFrom).toBe('e1b-all')
    expect(e3.anchor).toEqual(planned('e1b-all').anchor)
  })

  it('runs each correct approach killed, slowed and through the proxy without a fault, redis restarted four ways besides, and naive once as the control, at 10,000', () => {
    expect(blocksOf(e3).map((block) => block.map(rowOf))).toEqual([
      killedAndSlowed('queue'),
      ['naive 10000 undisturbed'],
      killedAndSlowed('update'),
      killedAndSlowed('for_update'),
      killedAndSlowed('optimistic'),
      [...killedAndSlowed('redis'), 'redis 10000 redis-restarted', 'redis 10000 redis-killed', 'redis 10000 redis-tail-lost', 'redis 10000 redis-wiped'],
    ])
    expect(
      blocksOf(e3)
        .flat()
        .every((plan) => plan.kind === 'drop' && plan.stock === 1000),
    ).toBe(true)
    expect(
      blocksOf(e3)
        .flat()
        .filter((plan) => plan.kind === 'drop' && plan.fault === 'postgres-slowed')
        .every((plan) => plan.kind === 'drop' && plan.proxied),
    ).toBe(true)
  })

  it("runs its blocks in three orders, chosen so the centre of each approach's runs falls in each third of the evening once over three sessions", () => {
    const approachOrder = (stood: number) => [...new Set(cellOrder(e3, stood).map((plan) => plan.approach))]
    expect([0, 1, 2].map(approachOrder)).toEqual([
      ['queue', 'naive', 'update', 'for_update', 'optimistic', 'redis'],
      ['redis', 'queue', 'naive', 'update', 'for_update', 'optimistic'],
      ['for_update', 'optimistic', 'redis', 'queue', 'naive', 'update'],
    ])
    for (const approach of approaches) {
      const thirds = [0, 1, 2].map((stood) => {
        const order = cellOrder(e3, stood)
        const places = order.flatMap((plan, place) => (plan.approach === approach ? [place] : []))
        const centre = (Math.min(...places) + Math.max(...places) + 1) / 2
        return Math.floor((centre * 3) / order.length)
      })
      expect(thirds.toSorted()).toEqual([0, 1, 2])
    }
  })

  it('comes back to its first order after three sessions that stood', () => {
    expect(cellOrder(e3, 3)).toEqual(cellOrder(e3, 0))
  })

  it("injects every fault at §11.6's fixed times, since no plan of its own carries drawn ones", () => {
    const fixed = { 'api-killed': [300], 'worker-killed': [1000, 12_000], 'postgres-slowed': [200] }
    for (const stood of [0, 1, 2]) {
      for (const plan of cellOrder(e3, stood)) {
        if (plan.kind !== 'drop') throw new Error('e3 runs drops only')
        expect(plan.faultAtMs).toBeUndefined()
        if (plan.fault !== undefined) expect(faultTimesMs(plan.fault, plan.faultAtMs)).toEqual(isRedisRestart(plan.fault) ? [500] : fixed[plan.fault])
      }
    }
    expect(killsOf('worker-killed', 'update').map(({ afterStartMs }) => afterStartMs)).toEqual([1000, 12_000])
    expect(killsOf('worker-killed', 'queue').map(({ afterStartMs }) => afterStartMs)).toEqual([1000, 12_000])
  })

  it('turns the rows inside every block, so no row runs first in its block in all three sessions', () => {
    for (const block of blocksOf(e3).filter((rows) => rows.length > 1)) {
      const rows = block.map(rowOf)
      const firsts = [0, 1, 2].map((stood) =>
        cellOrder(e3, stood)
          .map(rowOf)
          .find((row) => rows.includes(row)),
      )
      expect(new Set(firsts).size).toBe(3)
    }
  })

  it('keeps every proxied baseline right before its slowed run in every order a session can reach', () => {
    for (const stood of [0, 1, 2, 3, 4, 5]) {
      const rows = cellOrder(e3, stood).map(rowOf)
      for (const approach of ['update', 'for_update', 'optimistic', 'redis', 'queue'])
        expect(rows[rows.indexOf(`${approach} 10000 proxied`) + 1]).toBe(`${approach} 10000 postgres-slowed`)
    }
  })
})

describe('e4', () => {
  const e4 = planned('e4')
  const orders = [0, 1, 2].map((stood) => cellOrder(e4, stood))
  const [cells = []] = orders
  const shapeOf = (plan: Plan) =>
    plan.kind === 'drop' ? [plan.fleet?.addresses, plan.defenses, plan.admissionShare !== undefined, plan.lineOrder ?? 'lottery'] : []
  const off = { limits: false, proofOfWork: false }
  const roomAlone = { limits: false, proofOfWork: true }
  const on = { limits: true, proofOfWork: true }

  it("is held to e1b-all's anchor and runs update against the fleet in every cell, at 10,000 humans and 1,000 units, 8 cells a session and 24 in three", () => {
    expect(e4.anchorFrom).toBe('e1b-all')
    expect(e4.anchor).toEqual(dropPlan('update', 10_000, 1000))
    for (const plan of orders.flat()) expect(plan).toMatchObject({ kind: 'drop', approach: 'update', burst: 10_000, stock: 1000 })
    expect(orders.flat()).toHaveLength(24)
  })

  it('runs everything off and the room alone at 1,000 addresses only, since without the limits nothing counts per address, and the limits alone, everything on and everything on in arrival order at 20 and at 1,000', () => {
    expect(cells.map(shapeOf)).toEqual([
      [1000, off, false, 'lottery'],
      [1000, roomAlone, true, 'lottery'],
      [20, on, false, 'lottery'],
      [1000, on, false, 'lottery'],
      [20, on, true, 'lottery'],
      [1000, on, true, 'lottery'],
      [20, on, true, 'arrival'],
      [1000, on, true, 'arrival'],
    ])
  })

  it('runs every room cell at 0.8 of capacity with half its humans before the start, as e2 does, and puts only a room in arrival order', () => {
    for (const plan of orders.flat()) {
      if (plan.kind !== 'drop') continue
      if (plan.admissionShare !== undefined) expect(plan).toMatchObject({ admissionShare: 0.8, earlyShare: 0.5 })
      expect(earlyShareRefusal(plan) ?? lineOrderRefusal(plan)).toBeUndefined()
    }
  })

  it('turns its cells one place per session, so a different cell runs first in each of its three sessions', () => {
    expect(orders.map(([first]) => first)).toEqual(cells.slice(0, 3))
    const described = (order: Plan[]) => order.map((plan) => JSON.stringify(plan)).toSorted()
    for (const order of orders) expect(described(order)).toEqual(described(cells))
  })

  it("waits for E5: refused until both the phone's and the script's solve times are measured", () => {
    expect(roomRefusal('e4', plansOf(e4), phoneSolveTimes, scriptSolveTimes)).toMatch(/placeholder/)
    expect(roomRefusal('e4', plansOf(e4), measured, scriptSolveTimes)).toMatch(/placeholder/)
    expect(roomRefusal('e4', plansOf(e4), phoneSolveTimes, measured)).toMatch(/placeholder/)
    expect(roomRefusal('e4', plansOf(e4), measured, measured)).toBeUndefined()
  })
})
