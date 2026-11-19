import type { SolveTimes } from '@szechuan/loadgen'
import type { Fault } from '../faults.ts'
import { redisRestarts } from '../redis-restarts.ts'
import {
  approaches,
  capacityPlan,
  type Disturbance,
  dropPlan,
  type FleetPlan,
  type LabApproach,
  type Plan,
  postgresApproaches,
  roomSolveTimesRefusal,
  type UnmutatedDrop,
  type UnmutatedPlan,
  unsampledRedisDrop,
} from '../runs.ts'
import type { Defenses } from '../system.ts'

interface Turns {
  blockTurn?: number
  innerTurn?: number
}

interface Planned {
  anchor: UnmutatedPlan
  anchorFrom?: string
  probes?: UnmutatedPlan[][]
}

export type Series = Planned &
  ((Turns & { blocks: UnmutatedPlan[][]; orders?: never }) | { orders: UnmutatedPlan[][]; blocks?: never; blockTurn?: never; innerTurn?: never })

const stock = 1000
const e1bBursts = [2500, 5000, 10_000]
const cellsOf = (lineup: readonly LabApproach[], bursts: readonly number[]) =>
  lineup.flatMap((approach) => bursts.map((burst) => [dropPlan(approach, burst, stock)]))
const naiveWith = (databaseConnections: number) => e1bBursts.map((burst) => dropPlan('naive', burst, stock, databaseConnections))
const e1b: Series = { anchor: dropPlan('update', 10_000, stock), blocks: cellsOf(postgresApproaches, e1bBursts) }
const unsampledBurst = 10_000
const samplerPair = (sampled: UnmutatedPlan, unsampled: UnmutatedPlan): UnmutatedPlan[] => [sampled, unsampled, unsampled, sampled]
const e1bAllCell = (approach: LabApproach, burst: number): UnmutatedPlan[] =>
  approach === 'redis' && burst === unsampledBurst
    ? samplerPair(dropPlan(approach, burst, stock), unsampledRedisDrop(burst, stock))
    : [dropPlan(approach, burst, stock)]

const e3Burst = 10_000
const e3Drop = (approach: LabApproach, disturbance: Disturbance = {}): UnmutatedDrop => ({ ...dropPlan(approach, e3Burst, stock), ...disturbance })
const e3Units = (approach: LabApproach): UnmutatedPlan[][] => {
  if (approach === 'naive') return [[e3Drop(approach)]]
  const units = [
    [e3Drop(approach, { fault: 'api-killed' })],
    [e3Drop(approach, { fault: 'worker-killed' })],
    [e3Drop(approach, { proxied: true }), e3Drop(approach, { fault: 'postgres-slowed', proxied: true })],
  ]
  return approach === 'redis' ? [...units, ...redisRestarts.map((fault) => [e3Drop(approach, { fault })])] : units
}
const e3BlockStarts = [5, 4, 2]
const e3: Series = {
  anchor: e1b.anchor,
  anchorFrom: 'e1b-all',
  orders: e3BlockStarts.map((start, session) => turned(approaches, start).flatMap((approach) => turned(e3Units(approach), session).flat())),
}

const e2Burst = 10_000
const e2Sweep = [0.5, 1, 1.5]
const earlyShare = 0.5
const e2Drop = (approach: LabApproach, admissionShare = 0.8): UnmutatedDrop => ({ ...dropPlan(approach, e2Burst, stock), admissionShare, earlyShare })
const e2Order = (session: number): UnmutatedPlan[] => {
  const six = turned(approaches, session).map((approach) => e2Drop(approach))
  const sweep = session < e2Sweep.length ? turned(e2Sweep, session).map((share) => e2Drop('update', share)) : []
  return [0, 1, 2].flatMap((third) => {
    const pair = six.slice(third * 2, third * 2 + 2)
    const swept = sweep[third]
    return swept ? [...pair, swept] : pair
  })
}
const e2: Series = { anchor: e1b.anchor, anchorFrom: 'e1b-all', orders: [0, 1, 2, 3, 4].map(e2Order) }

const e3RoomDrop = (approach: LabApproach, disturbance: Disturbance): UnmutatedDrop => ({
  ...dropPlan(approach, e3Burst, stock),
  ...disturbance,
  admissionShare: 0.8,
  earlyShare,
})
const roomFaultAtMs = [8000]
const e3RoomUnits = (approach: LabApproach): UnmutatedPlan[][] => {
  if (approach === 'naive') return [[e3RoomDrop(approach, {})]]
  const late = (fault: Exclude<Fault, 'postgres-slowed'>): UnmutatedPlan[] => [e3RoomDrop(approach, { fault, faultAtMs: roomFaultAtMs })]
  if (approach === 'redis') return redisRestarts.map(late)
  return [
    late('api-killed'),
    [e3RoomDrop(approach, { proxied: true }), e3RoomDrop(approach, { fault: 'postgres-slowed', proxied: true })],
    late('redis-tail-lost'),
    late('redis-wiped'),
  ]
}
const e3RoomApproaches: LabApproach[] = ['update', 'queue', 'redis', 'naive']
const e3Room: Series = {
  anchor: e1b.anchor,
  anchorFrom: 'e1b-all',
  orders: [0, 1, 2].map((session) => turned(e3RoomApproaches, session).flatMap((approach) => turned(e3RoomUnits(approach), session).flat())),
}

const e6: Series = {
  anchor: e1b.anchor,
  anchorFrom: 'e1b-all',
  blocks: [50, 200, 1000].map((sweepTickMs) => [{ ...dropPlan('update', 10_000, stock), sweepTickMs }]),
}

const e4Burst = 10_000
const e4Room = { admissionShare: 0.8, earlyShare }
const everythingOff = { limits: false, proofOfWork: false } as const
const roomAlone = { limits: false, proofOfWork: true } as const
const allOn = { limits: true, proofOfWork: true } as const
interface E4Setup {
  defenses: Defenses
  admissionShare?: number
  earlyShare?: number
  lineOrder?: 'arrival'
}
const unlimitedSetups: E4Setup[] = [{ defenses: everythingOff }, { ...e4Room, defenses: roomAlone }]
const limitedSetups: E4Setup[] = [{ defenses: allOn }, { ...e4Room, defenses: allOn }, { ...e4Room, defenses: allOn, lineOrder: 'arrival' }]
const fleetSizes = [20, 1000] as const
const e4Drop = (addresses: FleetPlan['addresses'], setup: E4Setup): UnmutatedDrop => ({ ...dropPlan('update', e4Burst, stock), fleet: { addresses }, ...setup })
const e4: Series = {
  anchor: e1b.anchor,
  anchorFrom: 'e1b-all',
  blocks: [
    ...unlimitedSetups.map((setup) => [e4Drop(1000, setup)]),
    ...limitedSetups.flatMap((setup) => fleetSizes.map((addresses) => [e4Drop(addresses, setup)])),
  ],
}

const e1aRates = [100, 200, 400, 800, 1600, 3200]
const e1aAnchor = capacityPlan('update', 1600)
const e1aLines = (rate: number): UnmutatedPlan[] => [
  capacityPlan('update', rate),
  capacityPlan('for_update', rate),
  capacityPlan('optimistic', rate),
  capacityPlan('update', rate, 8),
  capacityPlan('update', rate, 64),
]
const fastLines = (rate: number): UnmutatedPlan[] => [capacityPlan('redis', rate), capacityPlan('queue', rate)]
const ladder = (lines: (rate: number) => UnmutatedPlan[]) => ({
  blocks: e1aRates.map(lines),
  blockTurn: 2,
  innerTurn: 1,
})

export const series = new Map<string, Series>([
  ['e1b', e1b],
  ['e1b-20k', { anchor: e1b.anchor, anchorFrom: 'e1b', blocks: cellsOf(postgresApproaches, [20_000]) }],
  ['e1b-naive', { anchor: e1b.anchor, blocks: [20, 1, 4].map(naiveWith) }],
  ['e1a', { anchor: e1aAnchor, ...ladder(e1aLines) }],
  [
    'e1b-all',
    { anchor: e1b.anchor, blocks: approaches.flatMap((approach) => e1bBursts.map((burst) => e1bAllCell(approach, burst))), blockTurn: 6, innerTurn: 2 },
  ],
  ['e1b-all-20k', { anchor: e1b.anchor, anchorFrom: 'e1b-all', blocks: cellsOf(postgresApproaches, [20_000]), probes: cellsOf(['redis', 'queue'], [20_000]) }],
  ['e1a-all', { anchor: e1aAnchor, ...ladder((rate) => [...e1aLines(rate), ...fastLines(rate)]), probes: [fastLines(6400)] }],
  ['e3', e3],
  ['e2', e2],
  ['e3-room', e3Room],
  ['e6', e6],
  ['e4', e4],
])

function turned<T>(items: readonly T[], by: number): T[] {
  const start = by % items.length
  return [...items.slice(start), ...items.slice(0, start)]
}

function inTurn(blocks: readonly Plan[][], { blockTurn = 1, innerTurn = 0 }: Turns, sessionsStood: number): Plan[] {
  return turned(blocks, sessionsStood * blockTurn).flatMap((block) => turned(block, sessionsStood * innerTurn))
}

export function cellOrder(planned: Series, sessionsStood: number): Plan[] {
  if (!('orders' in planned)) return inTurn(planned.blocks, planned, sessionsStood)
  const order = planned.orders[sessionsStood % planned.orders.length]
  if (!order) throw new Error('a series with orders needs at least one')
  return order
}

export function probeOrder(planned: Series, sessionsStood: number): Plan[] {
  return inTurn(planned.probes ?? [], 'orders' in planned ? {} : planned, sessionsStood)
}

export function plansOf(planned: Series): Plan[] {
  return [planned.anchor, ...('orders' in planned ? planned.orders : planned.blocks).flat(), ...(planned.probes ?? []).flat()]
}

export function roomRefusal(series: string, plans: readonly Plan[], phone: SolveTimes, script: SolveTimes): string | undefined {
  return plans.map((plan) => roomSolveTimesRefusal(series, plan, phone, script)).find((refusal) => refusal !== undefined)
}
