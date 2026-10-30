import type { ServerSnapshot, VmSample, WindowsSample } from '../samplers.ts'
import type { BusyProcess, Environment, LaptopEnvironment } from '../environment.ts'
import type { Floors, GeneratorStep, ReferenceCell, Repetition, Timed } from './measures.ts'

const spreadLimit = 0.1
const keptUpShare = 0.95
const lagLimitMs = 20
const driftEdge = 3

interface Capacity {
  vcpus: number
  rate: number
  passed: number
  of: number
  medianWorstScheduleLagP99Ms: number
  medianWorstDispatchP50Ms: number
}

export interface LaptopRecord {
  environment: LaptopEnvironment
  sampleSeconds: number
  settings: Readonly<Record<string, unknown>>
  idleBefore: Timed
  busiestAtIdle: readonly BusyProcess[]
  calibration: number
  rate: number
  repetitions: readonly Repetition[]
  idleAfter: Timed
}

export interface ServerRecord {
  environment: Environment
  settings: Readonly<Record<string, unknown>>
  floors: Floors
  calibration: number
  rate: number
  cells: readonly ReferenceCell[]
  snapshots: readonly ServerSnapshot[]
}

function mean(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length / 2
  return Number.isInteger(middle) ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[Math.floor(middle)] ?? 0)
}

export function spread(values: readonly number[]): number {
  return (Math.max(...values) - Math.min(...values)) / median(values)
}

export function firstToLast(values: readonly number[]): number | null {
  if (values.length < 2 * driftEdge) return null
  return mean(values.slice(-driftEdge)) / mean(values.slice(0, driftEdge)) - 1
}

export function quietDuring(windows: readonly WindowsSample[], vm: readonly VmSample[], { startedAt, endedAt }: Timed, intervalMs: number) {
  const inside = <T extends { at: number }>(samples: readonly T[]) => samples.filter((sample) => sample.at - intervalMs >= startedAt && sample.at <= endedAt)
  const windowsInside = inside(windows)
  const vmInside = inside(vm)
  if (windowsInside.length === 0 || vmInside.length === 0)
    throw new Error(`a sampler recorded nothing from ${new Date(startedAt).toISOString()} to ${new Date(endedAt).toISOString()}`)
  return {
    windowsSamples: windowsInside.length,
    vmSamples: vmInside.length,
    processorPerformanceMean: mean(windowsInside.map((sample) => sample.processorPerformance)),
    processorPerformanceMin: Math.min(...windowsInside.map((sample) => sample.processorPerformance)),
    outsideVmMeanPercent: mean(windowsInside.map((sample) => sample.outsideVmPercent)),
    outsideVmMaxPercent: Math.max(...windowsInside.map((sample) => sample.outsideVmPercent)),
    othersCoresMean: mean(vmInside.map((sample) => sample.othersCores)),
    othersCoresMax: Math.max(...vmInside.map((sample) => sample.othersCores)),
    othersIoMBpsMax: Math.max(...vmInside.map((sample) => sample.othersIoMBps)),
    cpuSomeMax: Math.max(...vmInside.map((sample) => sample.cpuSome)),
    ioSomeMax: Math.max(...vmInside.map((sample) => sample.ioSome)),
  }
}

export function generatorCapacity(repetitions: readonly (readonly GeneratorStep[])[]): Capacity[] {
  return (repetitions[0] ?? []).map((step, position) => {
    const across = repetitions.flatMap((steps) => steps[position] ?? [])
    return {
      vcpus: step.vcpus,
      rate: step.rate,
      passed: across.filter((each) => each.worstScheduleLagP99Ms < lagLimitMs && each.failures === 0).length,
      of: across.length,
      medianWorstScheduleLagP99Ms: median(across.map((each) => each.worstScheduleLagP99Ms)),
      medianWorstDispatchP50Ms: median(across.map((each) => each.worstDispatchP50Ms)),
    }
  })
}

export function sustained(capacity: readonly Capacity[]): { vcpus: number; rate: number | null }[] {
  const vcpus = [...new Set(capacity.map((step) => step.vcpus))]
  return vcpus.map((count) => {
    const steps = capacity.filter((step) => step.vcpus === count).sort((a, b) => a.rate - b.rate)
    const firstFailed = steps.findIndex((step) => step.passed < step.of)
    const held = firstFailed === -1 ? steps : steps.slice(0, firstFailed)
    return { vcpus: count, rate: held.at(-1)?.rate ?? null }
  })
}

export function turboOff(environment: Pick<LaptopEnvironment, 'maxProcessorState' | 'maxProcessorStateClass1'>): boolean {
  return environment.maxProcessorState < 100 && environment.maxProcessorStateClass1 < 100
}

interface Deciding {
  throughputSpread: number
  openLoopP50Spread: number
  cellsBehind: number
}

export function decide({ throughputSpread, openLoopP50Spread, cellsBehind }: Deciding, turboIsOff: boolean): 'laptop' | 'turbo_off' | 'stop_and_report' {
  if (throughputSpread < spreadLimit && openLoopP50Spread < spreadLimit && cellsBehind === 0) return 'laptop'
  return turboIsOff ? 'stop_and_report' : 'turbo_off'
}

function floorsOf(floors: Floors) {
  return {
    fsyncUsecsPerOp: floors.fsync.usecsPerOp,
    selectOne: { p50Ms: floors.selectOne.p50Ms, p99Ms: floors.selectOne.p99Ms },
    emptyEndpoint: { p50Ms: floors.emptyEndpoint.p50Ms, p99Ms: floors.emptyEndpoint.p99Ms },
    redis: { pingRoundTripMs: floors.redis.pingRoundTripMs, emptyLuaRoundTripMs: floors.redis.emptyLuaRoundTripMs },
  }
}

function floorSpread(values: readonly number[]) {
  return { median: median(values), spread: spread(values) }
}

function decidingNumbers(cells: readonly ReferenceCell[]) {
  const throughputs = cells.map((cell) => cell.throughput)
  const p50s = cells.map((cell) => cell.openLoop.p50Ms)
  const p99s = cells.map((cell) => cell.openLoop.p99Ms)
  return {
    throughput: { median: median(throughputs), spread: spread(throughputs), firstToLast: firstToLast(throughputs) },
    openLoopP50Ms: { median: median(p50s), spread: spread(p50s), firstToLast: firstToLast(p50s) },
    openLoopP99Ms: { median: median(p99s), spread: spread(p99s) },
    cellsBehind: cells.filter((cell) => cell.openLoop.count < keptUpShare * cell.openLoop.expected).length,
  }
}

export function laptopSummary(record: LaptopRecord, windows: readonly WindowsSample[], others: readonly VmSample[]) {
  const { environment, settings, idleBefore, busiestAtIdle, calibration, rate, repetitions, idleAfter } = record
  const quiet = (window: Timed) => quietDuring(windows, others, window, record.sampleSeconds * 1000)
  const pinned = decidingNumbers(repetitions.map((each) => each.reference.pinned))
  const unpinned = decidingNumbers(repetitions.map((each) => each.reference.unpinned))
  const performance = repetitions.map(
    (each) =>
      quiet({
        startedAt: Math.min(each.reference.pinned.startedAt, each.reference.unpinned.startedAt),
        endedAt: Math.max(each.reference.pinned.endedAt, each.reference.unpinned.endedAt),
      }).processorPerformanceMean,
  )
  const capacity = generatorCapacity(repetitions.map((each) => each.generator))
  const turboIsOff = turboOff(environment)
  const placed = (cell: ReferenceCell) => ({ throughput: cell.throughput, openLoop: cell.openLoop, quiet: quiet(cell) })
  return {
    experiment: 'spike',
    environment,
    settings: { ...settings, calibrationThroughput: calibration, openLoopRate: rate },
    idle: { before: quiet(idleBefore), after: quiet(idleAfter), busiestWindowsProcessesBefore: busiestAtIdle },
    repetitions: repetitions.map((each, index) => ({
      order: each.order,
      ...floorsOf(each),
      reference: { pinned: placed(each.reference.pinned), unpinned: placed(each.reference.unpinned) },
      processorPerformanceMeanDuringCells: performance[index],
      generator: each.generator,
    })),
    reference: { pinned, unpinned },
    floors: {
      fsyncUsecsPerOp: floorSpread(repetitions.map((each) => each.fsync.usecsPerOp)),
      selectOneP50Ms: floorSpread(repetitions.map((each) => each.selectOne.p50Ms)),
      emptyEndpointP50Ms: floorSpread(repetitions.map((each) => each.emptyEndpoint.p50Ms)),
      redisPingRoundTripMs: floorSpread(repetitions.map((each) => each.redis.pingRoundTripMs)),
      redisEmptyLuaRoundTripMs: floorSpread(repetitions.map((each) => each.redis.emptyLuaRoundTripMs)),
    },
    thermal: { processorPerformanceMeanFirstToLast: firstToLast(performance), processorPerformanceMeanLowest: Math.min(...performance) },
    generator: { lagLimitMs, steps: capacity, sustained: sustained(capacity) },
    decision: {
      spreadLimit,
      decidedOn: 'pinned',
      turboOff: turboIsOff,
      outcome: decide(
        { throughputSpread: pinned.throughput.spread, openLoopP50Spread: pinned.openLoopP50Ms.spread, cellsBehind: pinned.cellsBehind },
        turboIsOff,
      ),
    },
  }
}

export function serverSummary({ environment, settings, floors, calibration, rate, cells, snapshots }: ServerRecord) {
  return {
    experiment: 'spike',
    environment,
    settings: { ...settings, calibrationThroughput: calibration, openLoopRate: rate },
    floors: floorsOf(floors),
    repetitions: cells.map((cell) => ({ throughput: cell.throughput, openLoop: cell.openLoop })),
    reference: decidingNumbers(cells),
    busy: {
      snapshots,
      othersCoresMedian: median(snapshots.map((snapshot) => snapshot.othersCores)),
      loadAverageMedian: median(snapshots.map((snapshot) => snapshot.loadAverage)),
      cpuSomeMedian: median(snapshots.map((snapshot) => snapshot.cpuSome)),
      ioSomeMedian: median(snapshots.map((snapshot) => snapshot.ioSome)),
    },
  }
}
