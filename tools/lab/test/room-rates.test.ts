import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { approaches, dropPlan, type LabApproach } from '../src/runs.ts'
import { heldCapacities, roomApproaches, roomCells, withAdmissionRate } from '../src/session/room-rates.ts'
import { plansOf, series } from '../src/session/series.ts'

const lineOf = (approach: LabApproach, sustained: number | null, databaseConnections = 20) => ({ approach, databaseConnections, sustained, ceiling: sustained })
const everyLine = (sustained: number) => (['update', 'for_update', 'optimistic', 'redis', 'queue'] as const).map((approach) => lineOf(approach, sustained))
const withLine = (sustained: number, approach: LabApproach, its: number | null) => [
  ...everyLine(sustained).filter((line) => line.approach !== approach),
  lineOf(approach, its),
]
const aSession = (session: number, runAgain: boolean, extra: object) => ({ session, runAgain, anchor: { numbers: { achieved: 1600 } }, ...extra })
const everyApproach = (capacity: number) => ({
  naive: capacity,
  update: capacity,
  for_update: capacity,
  optimistic: capacity,
  redis: capacity,
  queue: capacity,
})
const threeStood = (sustained: number) => [1, 2, 3].map((session) => aSession(session, false, { capacities: everyLine(sustained) }))
const roomPlansOf = (name: string) => {
  const planned = series.get(name)
  if (!planned) throw new Error(`no series ${name}`)
  return plansOf(planned)
}
const nightOfTheWindows = [1, 2, 3].map((session): unknown =>
  JSON.parse(readFileSync(new URL(`../../../bench/results/e1a-all/2026-11-17/session-${String(session)}.json`, import.meta.url), 'utf8')),
)

describe("a room session's capacities", () => {
  it("take each approach's median sustained step on its 20-connection line over e1a-all's sessions that stood, and give naive update's", () => {
    const lender = [
      aSession(1, false, { capacities: everyLine(200) }),
      aSession(2, false, { capacities: everyLine(400) }),
      aSession(3, true, { capacities: everyLine(6400) }),
      aSession(4, false, { capacities: [...everyLine(800), lineOf('update', 3200, 8)] }),
    ]

    const held = heldCapacities('e2', approaches, [], lender)

    expect(held.from).toBe("e1a-all's sessions that stood")
    expect(Object.fromEntries(held.capacities)).toEqual(everyApproach(400))
  })

  it("refuse a room session until all three of e1a-all's sessions have stood", () => {
    const twoStood = [
      aSession(1, false, { capacities: everyLine(200) }),
      aSession(2, true, { capacities: everyLine(200) }),
      aSession(3, false, { capacities: everyLine(400) }),
    ]

    expect(() => heldCapacities('e2', approaches, [], twoStood)).toThrow("a room session needs all 3 of e1a-all's sessions to have stood untraced, and 2 have")
  })

  it('leave out a traced session of e1a-all, which never serves as a reference', () => {
    const oneTraced = [
      aSession(1, false, { capacities: everyLine(200) }),
      aSession(2, false, { capacities: everyLine(200), settings: { trace: { activitySampleEveryMs: 100 } } }),
      aSession(3, false, { capacities: everyLine(400) }),
    ]

    expect(() => heldCapacities('e2', approaches, [], oneTraced)).toThrow('and 2 have')
  })

  it("count a line that sustained nothing as 0, so the windows' e1a-all, where optimistic collapsed in session 1 only, gives it 100", () => {
    const held = heldCapacities('e2', roomApproaches(roomPlansOf('e2')), [], nightOfTheWindows)

    expect(Object.fromEntries(held.capacities)).toEqual({ naive: 200, update: 200, for_update: 100, optimistic: 100, redis: 1600, queue: 1600 })
    expect(roomCells(roomPlansOf('e2'), held).leftOut).toEqual([])
  })

  it('cover only the approaches the series runs behind the room, so a line no room cell uses can neither refuse nor appear', () => {
    const held = heldCapacities('e3-room', roomApproaches(roomPlansOf('e3-room')), [], nightOfTheWindows)
    const noOptimisticLine = threeStood(400).map((session) => ({ ...session, capacities: everyLine(400).filter(({ approach }) => approach !== 'optimistic') }))

    expect(Object.fromEntries(held.capacities)).toEqual({ update: 200, queue: 1600, redis: 1600, naive: 200 })
    expect(Object.fromEntries(heldCapacities('e3-room', ['update', 'queue'], [], noOptimisticLine).capacities)).toEqual({ update: 400, queue: 400 })
    expect(() => heldCapacities('e2', ['update', 'optimistic'], [], noOptimisticLine)).toThrow(
      'a session of e1a-all that stood has no optimistic line on 20 connections',
    )
  })

  it('leave out the room cells of an approach whose line sustained nothing in most sessions, and say why', () => {
    const lender = [
      aSession(1, false, { capacities: withLine(400, 'optimistic', null) }),
      aSession(2, false, { capacities: withLine(400, 'optimistic', null) }),
      aSession(3, false, { capacities: withLine(400, 'optimistic', 100) }),
    ]
    const plans = roomPlansOf('e2')

    const held = heldCapacities('e2', roomApproaches(plans), [], lender)
    const { cells, leftOut } = roomCells(plans, held)

    expect(held.capacities.get('optimistic')).toBe(0)
    expect(cells).toEqual(plans.filter((plan) => plan.approach !== 'optimistic'))
    expect(leftOut).toEqual(["optimistic runs no room cell, since its capacity from e1a-all's sessions that stood is 0"])
  })

  it("are held to what the series' first session that stood recorded, a 0 included, whatever e1a-all says since", () => {
    const own = [aSession(2, false, { roomCapacities: { ...everyApproach(250), optimistic: 0 } }), aSession(1, true, { roomCapacities: everyApproach(999) })]

    const held = heldCapacities('e2', approaches, own, threeStood(800))

    expect(held.from).toBe("e2's first session that stood (session 2, epoch 1)")
    expect(Object.fromEntries(held.capacities)).toEqual({ ...everyApproach(250), optimistic: 0 })
    expect(roomCells(roomPlansOf('e2'), held).leftOut).toEqual([
      "optimistic runs no room cell, since its capacity from e2's first session that stood (session 2, epoch 1) is 0",
    ])
    expect(() => heldCapacities('e2', approaches, [aSession(1, false, {})], threeStood(800))).toThrow(
      "e2's first session that stood (session 1, epoch 1) recorded no room capacities",
    )
  })

  it('carry over from an earlier epoch, so a new epoch admits buyers at the rates the series always held', () => {
    const own = [aSession(16, false, { epoch: 2, roomCapacities: everyApproach(999) }), aSession(2, false, { roomCapacities: everyApproach(160) })]

    const held = heldCapacities('e2', approaches, own, threeStood(800))

    expect(held.from).toBe("e2's first session that stood (session 2, epoch 1)")
    expect(Object.fromEntries(held.capacities)).toEqual(everyApproach(160))
  })

  it('leave every cell of a series without the room as it is', () => {
    const plans = roomPlansOf('e1b-all')

    expect(roomApproaches(plans)).toEqual([])
    expect(roomCells(plans, undefined)).toEqual({ cells: plans, leftOut: [] })
  })

  it("turn a plan's share into a whole rate, and leave a plan without a share as it is", () => {
    const capacities = new Map(approaches.map((approach) => [approach, 333]))
    const plain = dropPlan('update', 10_000, 1000)

    expect(withAdmissionRate({ ...plain, admissionShare: 0.8 }, capacities)).toEqual({ ...plain, admissionShare: 0.8, admissionRate: 266 })
    expect(withAdmissionRate({ ...plain, admissionShare: 1.5 }, capacities)).toMatchObject({ admissionRate: 500 })
    expect(withAdmissionRate(plain, capacities)).toBe(plain)
  })
})
