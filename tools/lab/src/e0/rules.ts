import type { BusyProcess } from '../environment.ts'
import type { Appendfsync, GeneratorStep } from '../measures.ts'
import { noisyProcesses } from '../quiet.ts'
import { mean } from '../statistics.ts'

export const queueWaitLimitMs = 1

export function namedLoops(processes: readonly BusyProcess[], loops: readonly number[], processors: number): number {
  const halfCore = 100 / processors / 2
  return noisyProcesses(processes).filter((process) => loops.includes(process.pid) && process.percentOfMachine >= halfCore).length
}

export function poolPasses({ failures, worstQueueWaitP99Ms }: GeneratorStep): boolean {
  return failures === 0 && worstQueueWaitP99Ms < queueWaitLimitMs
}

interface QueueWalRun {
  walLevel: 'replica' | 'logical'
  achieved: number
  p50Ms: number
}

export function queueWalMeans(runs: readonly QueueWalRun[], walLevel: QueueWalRun['walLevel']): { achieved: number; p50Ms: number } {
  const at = runs.filter((run) => run.walLevel === walLevel)
  return { achieved: mean(at.map((run) => run.achieved)), p50Ms: mean(at.map((run) => run.p50Ms)) }
}

interface ClaimRun {
  appendfsync: Appendfsync
  claimsPerSecond: number
  roundTripMs: number
}

export function claimMeans(runs: readonly ClaimRun[], appendfsync: Appendfsync): { claimsPerSecond: number; roundTripMs: number } {
  const at = runs.filter((run) => run.appendfsync === appendfsync)
  return { claimsPerSecond: mean(at.map((run) => run.claimsPerSecond)), roundTripMs: mean(at.map((run) => run.roundTripMs)) }
}
