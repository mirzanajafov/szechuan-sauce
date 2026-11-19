import type { Verdict, Violation } from '@szechuan/invariants'
import type { RequestRecord, SolveTimes } from '@szechuan/loadgen'
import type { ClockReading, ClockStep } from '../src/clock-steps.ts'
import type { RefusedWrite, SettledDrop, TickFailure } from '../src/container-logs.ts'
import type { FaultLog } from '../src/faults.ts'
import type { Downtime } from '../src/kills.ts'
import type { RedisOutage } from '../src/redis-restarts.ts'
import type { LinkChange, ProbePair, Slowdown } from '../src/slow-link.ts'
import type { GeneratorStep } from '../src/measures.ts'
import type { ProxyPath } from '../src/proxy-path.ts'
import type { QuietStats } from '../src/quiet.ts'
import type { Expiry } from '../src/expiry.ts'
import type { BalancerReading, DropSettings, Run, SlotLoad } from '../src/runs.ts'
import type { ClockRecord } from '../src/samplers.ts'

export function measuredSolveTimes(): SolveTimes {
  return { measured: true, device: 'a test phone', samplesMs: [900] }
}

export function placeholderSolveTimes(): SolveTimes {
  return { measured: false, medianMs: 1000, sigma: 0.32 }
}

export function aHold(buyer: number) {
  return {
    outcome: 'held',
    reservation: {
      id: `r${String(buyer)}`,
      status: 'held',
      idempotencyKey: `buyer-${String(buyer)}-key-1`,
      expiresAt: '2026-10-30T12:00:10.000Z',
      confirmedAt: null,
    },
  }
}

export function aConfirmation(buyer: number) {
  const { reservation } = aHold(buyer)
  return { outcome: 'confirmed', reservation: { ...reservation, status: 'confirmed', confirmedAt: '2026-10-30T12:00:05.000Z' } }
}

export function aRecord(overrides: Partial<RequestRecord> = {}): RequestRecord {
  const buyer = overrides.buyer ?? 1
  return {
    buyer,
    actor: 'human',
    type: 'purchase',
    key: `buyer-${String(buyer)}-key-1`,
    scheduledAt: 0,
    sentAt: 0,
    leftQueueAt: 0,
    endedAt: 10,
    delivery: 'answered',
    status: 201,
    answer: aHold(buyer),
    late: null,
    ...overrides,
  }
}

const payStatuses = { confirmed: 200, payment_failed: 402, too_late: 410 }

export function aPayment(buyer: number, outcome: keyof typeof payStatuses, overrides: Partial<RequestRecord> = {}): RequestRecord {
  const answers = {
    confirmed: aConfirmation(buyer),
    payment_failed: { outcome: 'payment_failed' },
    too_late: { outcome: 'too_late', reservation: { ...aHold(buyer).reservation, status: 'expired' } },
  }
  return aRecord({ buyer, type: 'pay', key: `buyer-${String(buyer)}-key-2`, status: payStatuses[outcome], answer: answers[outcome], ...overrides })
}

export function notStarted(buyer: number, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return aRecord({ buyer, status: 409, answer: { outcome: 'not_started', startsAt: '2026-10-30T12:00:00.000Z' }, ...overrides })
}

export function queued(buyer: number, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return aRecord({ buyer, status: 202, answer: { outcome: 'queued', requestId: String(buyer) }, ...overrides })
}

export function aPoll(buyer: number, status: number, answer: unknown, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return aRecord({ buyer, type: 'poll', key: null, status, answer, requestId: String(buyer), ...overrides })
}

export function soldOut(buyer: number, final: boolean, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return aRecord({ buyer, status: 409, answer: { outcome: 'sold_out', final }, ...overrides })
}

export function aQuietRun(overrides: Partial<QuietStats> = {}): QuietStats {
  return {
    windowsSamples: 12,
    vmSamples: 12,
    processorPerformanceMean: 136,
    processorPerformanceMin: 120,
    outsideVmMeanPercent: 8,
    outsideVmMaxPercent: 20,
    othersCoresMean: 0.6,
    othersCoresMax: 2,
    othersIoMBpsMax: 1,
    cpuSomeMax: 0,
    ioSomeMax: 0,
    ...overrides,
  }
}

export function aVerdict(violated: boolean): Verdict {
  return {
    violations: violated ? [{ invariant: 'I1', message: 'unit 1,001 was held' }] : [],
    maxOversell: violated ? 1 : 0,
    oversellAtEnd: 0,
    unsold: 0,
    stuck: 0,
    longestOverdueMs: 0,
    soldOutAt: null,
    unknownOutcomes: 0,
    longestSlotOutMs: null,
    longestSlotSampleGapMs: null,
    sparseSampling: null,
    recoveries: [],
  }
}

export function aDowntime(overrides: Partial<Downtime> = {}): Downtime {
  return {
    container: 'szechuan-lab-worker-1',
    killScheduledAt: 1000,
    checkedAt: 900,
    lookupMs: null,
    killSentAt: 1002,
    killedAt: 1020,
    startScheduledAt: 6000,
    startSentAt: 6001,
    startedAt: 6040,
    servedAt: 6900,
    servedAnsweredAt: 6905,
    lastProbeError: null,
    keeper: null,
    ...overrides,
  }
}

export function aFaultLog(overrides: Partial<FaultLog> = {}): FaultLog {
  return { fault: 'worker-killed', clockOffsetMs: 1.4, downtimes: [aDowntime()], slowdown: null, outage: null, failure: null, ...overrides }
}

export function aRedisOutage(overrides: Partial<RedisOutage> = {}): RedisOutage {
  return {
    stopScheduledAt: 500,
    stopSentAt: 520,
    stoppedAt: 540,
    startedAt: 560,
    answerSentAt: 600,
    answeredAt: 690,
    runIds: { before: 'a1', after: 'b2' },
    addresses: { before: '172.30.0.2', after: '172.30.0.2' },
    cut: null,
    emptied: null,
    loadWarnings: [],
    ...overrides,
  }
}

export function aProbe(slowedByMs: number): ProbePair[] {
  return [1, 1, 2, 1, 1].map((directMs) => ({ directMs, proxiedMs: directMs + slowedByMs }))
}

export function aLinkChange(overrides: Partial<LinkChange> = {}): LinkChange {
  return { scheduledAt: 200, answeredAt: 230, toxics: [], probe: aProbe(0.125), ...overrides }
}

export function aSlowdown(overrides: Partial<Slowdown> = {}): Slowdown {
  return {
    idle: aProbe(0.125),
    slowed: aLinkChange({ toxics: ['latency-upstream', 'latency-downstream'], probe: aProbe(10.5) }),
    restored: aLinkChange({ scheduledAt: 10_200, answeredAt: 10_215 }),
    ...overrides,
  }
}

export function aGeneratorStep(overrides: Partial<GeneratorStep> = {}): GeneratorStep {
  return {
    vcpus: 4,
    rate: 8000,
    worstScheduleLagP99Ms: 5,
    worstDispatchP50Ms: 0.3,
    worstQueueWaitP99Ms: 0.02,
    failures: 0,
    markedOut: 0,
    healthChecks: 0,
    ...overrides,
  }
}

export function aClockReading(at: number, offsetNs: number, readNs = 200): ClockReading {
  return { at, offsetNs, readNs }
}

export function aClockRecord(steps: ClockStep[] = []): ClockRecord {
  return { readingCount: 1000, longestGapMs: 12, gapUnknown: null, steps, sampler: 'stopped' }
}

export const stepThresholdUs = 12
export const clockReadingGapUs = 10_200

export function aClockStep(fromMicros: number, byUs: number, readingGapUs = clockReadingGapUs): ClockStep {
  return { from: fromMicros / 1000, to: (fromMicros + readingGapUs + byUs) / 1000, byUs, thresholdUs: stepThresholdUs }
}

export const runStartMicros = 1_793_930_255_031_000
export const commitResolutionUs = 1

export function committedBeforeTheStart(byMicros: number): Violation {
  return {
    invariant: 'schedule',
    message: 'reservation a committed before the start',
    clockCauses: [{ kind: 'inversion', atMicros: runStartMicros + byMicros, byMicros, resolutionUs: commitResolutionUs }],
  }
}

export function committedAfterTheEnd(byMicros: number, atMicros = runStartMicros): Violation {
  return {
    invariant: 'schedule',
    message: 'reservation b committed after the drop ended, plus the longest a purchase may take',
    clockCauses: [{ kind: 'overrun', atMicros, byMicros, withinMs: 7000, resolutionUs: commitResolutionUs }],
  }
}

export const labStart = Date.parse('2026-10-30T12:00:00.000Z')

type JudgedRun = Pick<
  Run,
  | 'startsAt'
  | 'slotLoad'
  | 'verdict'
  | 'wallClock'
  | 'tickFailures'
  | 'refusedWrites'
  | 'stopped'
  | 'restarted'
  | 'faultLog'
  | 'path'
  | 'balancer'
  | 'setup'
  | 'records'
  | 'expiry'
>

interface JudgedRunParts {
  steps?: ClockStep[]
  tickFailures?: TickFailure[]
  refusedWrites?: RefusedWrite[]
  stopped?: string[]
  restarted?: string[]
  faultLog?: FaultLog
  path?: ProxyPath
  slotLoad?: SlotLoad
  balancer?: BalancerReading[]
  setup?: DropSettings
  records?: RequestRecord[]
  expiry?: Expiry | null
}

export function aDropSetup(overrides: Partial<DropSettings> = {}): DropSettings {
  return { approach: 'update', stock: 1000, holdSeconds: 10, sellingSeconds: 120, ...overrides }
}

export function aJudgedRun(
  verdict: Verdict,
  {
    steps = [],
    tickFailures = [],
    refusedWrites = [],
    stopped = [],
    restarted = [],
    faultLog,
    path,
    slotLoad,
    balancer = [],
    setup = aDropSetup(),
    records = [],
    expiry = null,
  }: JudgedRunParts = {},
): JudgedRun {
  return {
    startsAt: labStart,
    verdict,
    wallClock: aClockRecord(steps),
    tickFailures,
    refusedWrites,
    stopped,
    restarted,
    balancer,
    setup,
    records,
    expiry,
    ...(faultLog && { faultLog }),
    ...(path && { path }),
    ...(slotLoad && { slotLoad }),
  }
}

export function aTickFailure(failure: string, worker = 'szechuan-lab-worker-1'): TickFailure {
  return { worker, at: '2026-11-07T19:21:03.123456789Z', task: 'sweeping expired holds', failure, recoveredAt: null }
}

export function aRefusedWrite(constraint: string): RefusedWrite {
  return { at: '2026-11-07T19:21:03.123456789Z', relation: 'reservations', constraint }
}

export function aSettledDrop(overrides: Partial<SettledDrop> = {}): SettledDrop {
  return {
    worker: 'szechuan-lab-worker-1',
    dropId: 1,
    since: 'its load',
    passes: { count: 3, totalMs: 4, longestMs: 2, failed: 0 },
    loads: { count: 1, totalMs: 1, longestMs: 1, failed: 0 },
    compares: { count: 1, totalMs: 1, longestMs: 1, failed: 0 },
    orphans: { givenBack: 0, foundHeld: 0 },
    conflicts: 0,
    ...overrides,
  }
}

export function aVisit(
  buyer: number,
  type: 'challenge' | 'join' | 'status',
  status: number,
  answer: unknown,
  overrides: Partial<RequestRecord> = {},
): RequestRecord {
  return aRecord({ buyer, type, key: null, status, answer, ...overrides })
}

export function joinedAt(buyer: number, lineKey: number, overrides: Partial<RequestRecord> = {}): RequestRecord {
  const ticket = `k1.${Buffer.from(JSON.stringify({ purpose: 'ticket', key: lineKey })).toString('base64url')}.signature`
  return aVisit(buyer, 'join', 201, { outcome: 'joined', ticket }, overrides)
}
