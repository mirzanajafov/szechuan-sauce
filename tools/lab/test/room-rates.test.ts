import { describe, expect, it } from 'vitest'
import { approaches, dropPlan, type LabApproach } from '../src/runs.ts'
import { heldCapacities, withAdmissionRate } from '../src/session/room-rates.ts'

const lineOf = (approach: LabApproach, sustained: number | null, databaseConnections = 20) => ({ approach, databaseConnections, sustained, ceiling: sustained })
const everyLine = (sustained: number) => (['update', 'for_update', 'optimistic', 'redis', 'queue'] as const).map((approach) => lineOf(approach, sustained))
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

describe("a room session's capacities", () => {
  it("take each approach's median sustained step on its 20-connection line over e1a-all's sessions that stood, and give naive update's", () => {
    const lender = [
      aSession(1, false, { capacities: everyLine(200) }),
      aSession(2, false, { capacities: everyLine(400) }),
      aSession(3, true, { capacities: everyLine(6400) }),
      aSession(4, false, { capacities: [...everyLine(800), lineOf('update', 3200, 8)] }),
    ]

    const held = heldCapacities('e2', [], lender)

    expect(held.from).toBe("e1a-all's sessions that stood")
    expect(Object.fromEntries(held.capacities)).toEqual(everyApproach(400))
  })

  it("refuse a room session until all three of e1a-all's sessions have stood", () => {
    const twoStood = [
      aSession(1, false, { capacities: everyLine(200) }),
      aSession(2, true, { capacities: everyLine(200) }),
      aSession(3, false, { capacities: everyLine(400) }),
    ]

    expect(() => heldCapacities('e2', [], twoStood)).toThrow("a room session needs all 3 of e1a-all's sessions to have stood, and 2 have")
  })

  it('refuse a room session when any session that stood sustained no step for an approach, rather than take the median of the others', () => {
    const lender = [
      ...threeStood(400).slice(0, 2),
      aSession(3, false, { capacities: [...everyLine(400).filter(({ approach }) => approach !== 'queue'), lineOf('queue', null)] }),
    ]

    expect(() => heldCapacities('e2', [], lender)).toThrow('a session of e1a-all that stood has no sustained step for queue')
  })

  it("are held to what the series' first session that stood recorded, whatever e1a-all says since", () => {
    const own = [aSession(2, false, { roomCapacities: everyApproach(250) }), aSession(1, true, { roomCapacities: everyApproach(999) })]

    const held = heldCapacities('e2', own, threeStood(800))

    expect(held.from).toBe("e2's first session that stood")
    expect(Object.fromEntries(held.capacities)).toEqual(everyApproach(250))
    expect(() => heldCapacities('e2', [aSession(1, false, {})], threeStood(800))).toThrow("e2's first session that stood recorded no room capacities")
  })

  it("turn a plan's share into a whole rate, and leave a plan without a share as it is", () => {
    const capacities = new Map(approaches.map((approach) => [approach, 333]))
    const plain = dropPlan('update', 10_000, 1000)

    expect(withAdmissionRate({ ...plain, admissionShare: 0.8 }, capacities)).toEqual({ ...plain, admissionShare: 0.8, admissionRate: 266 })
    expect(withAdmissionRate({ ...plain, admissionShare: 1.5 }, capacities)).toMatchObject({ admissionRate: 500 })
    expect(withAdmissionRate(plain, capacities)).toBe(plain)
  })
})
