import type { DemoCurrent, DemoDrop } from '@szechuan/contracts'
import type { DemoView } from '../src/demo-view.ts'
import type { DropRun, E5Run, Expiry, FleetRun, RoomRun, Session } from '../src/server/results-files.ts'

export function aDrop(overrides: Partial<DemoDrop> = {}): DemoDrop {
  return {
    id: 1_000_001,
    approach: 'update',
    room: false,
    stock: 1000,
    status: 'selling',
    startsAt: '2026-11-19T10:00:15.000Z',
    endsAt: '2026-11-19T10:02:15.000Z',
    ...overrides,
  }
}

export function aCurrent(overrides: Partial<DemoCurrent> = {}): DemoCurrent {
  const drop = overrides.drop ?? aDrop()
  return {
    drop,
    live: { dropId: drop.id, status: drop.status, sellable: 640, held: 250, confirmed: 110, oversold: 0, line: null },
    verdict: { state: 'pending' },
    crowd: null,
    ...overrides,
  }
}

export function aDropView(overrides: Partial<DemoCurrent> = {}): DemoView {
  return { state: 'drop', current: aCurrent(overrides) }
}

export function aSettledDropView(overrides: Partial<DemoCurrent> = {}): DemoView {
  const drop = aDrop({ status: 'settled' })
  return aDropView({ drop, live: { dropId: drop.id, status: 'settled', sellable: 0, held: 0, confirmed: 1000, oversold: 0, line: null }, ...overrides })
}

export function aDropRun(overrides: Partial<DropRun> = {}): DropRun {
  return {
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
    soldOutMs: 3000,
    holdP50Ms: 1500,
    holdP99Ms: 2900,
    soldOutAnswerP50Ms: 40,
    errorShare: 0,
    earlierLoserShare: 0.5,
    ...overrides,
  }
}

export function anExpiry(overrides: Partial<Expiry> = {}): Expiry {
  return { sweepTickMs: 200, holds: 50, latenessP50Ms: 60, latenessP99Ms: 200, busyShares: [0.05, 0.05], ...overrides }
}

export function aRoomRun(overrides: Partial<RoomRun> = {}): RoomRun {
  return {
    share: 0.8,
    rate: 160,
    earlyShare: 0.5,
    lineOrder: 'lottery',
    humans: 11_000,
    joined: 11_000,
    admitted: 1063,
    admissionP50Ms: 4000,
    admissionP99Ms: 17_000,
    lineInversions: 0,
    ...overrides,
  }
}

export function aFleetRun(overrides: Partial<FleetRun> = {}): FleetRun {
  return { addresses: 1000, swarmLeadMs: 0, limits: true, proofOfWork: true, units: 0.37, holds: 0.35, hammerUnits: 0, ...overrides }
}

export function aSession(overrides: Partial<Session> = {}): Session {
  return {
    name: 'session-1',
    date: '2026-11-17',
    commit: '97de3a27270375d2705bd37da3fb33ca47aba11a',
    epoch: 1,
    traced: false,
    stop: null,
    conditions: {
      cpu: '12th Gen Intel(R) Core(TM) i7-1270P',
      logicalProcessors: 16,
      pluggedIn: true,
      powerMode: 'best performance',
      dockerCpus: 16,
      dockerMemoryGiB: 7.8,
      systemCpus: '0-11',
      clientCpus: '12,13,14,15',
      images: ['postgres:17.10-alpine'],
    },
    floors: { fsyncPerSecond: 300, selectP50Ms: 0.043, emptyEndpointP50Ms: 0.195 },
    runs: [{ role: 'cell', used: true, notCounted: [] }],
    drops: [aDropRun()],
    ladder: [],
    capacities: [],
    capacityProbes: [],
    ...overrides,
  }
}

export function anE5Run(overrides: Partial<E5Run> = {}): E5Run {
  return {
    name: 'e5-1',
    date: '2026-11-19',
    commit: 'cf30f498226919e2591670658b552b0dfb1b84a0',
    passes: true,
    difficulty: 18,
    challengeHashes: [2_000_000, 3_000_000],
    opensslPCore: 7_000_000,
    opensslPCoreWithoutSha: 4_500_000,
    opensslECore: 4_400_000,
    nodeOneVcpu: 1_000_000,
    joinsCosted: 1000,
    coreSecondsPerJoinsCosted: 357,
    checkUs: 11,
    ...overrides,
  }
}
