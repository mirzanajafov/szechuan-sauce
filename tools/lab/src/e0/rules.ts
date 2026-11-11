import type { BusyProcess } from '../environment.ts'
import type { Appendfsync, ClaimLoad, GeneratorStep } from '../measures.ts'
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
  closedLoop: ClaimLoad
  roundTrip: ClaimLoad
}

export function claimMeans(runs: readonly ClaimRun[], appendfsync: Appendfsync): { closedLoop: ClaimLoad; roundTrip: ClaimLoad } {
  const at = runs.filter((run) => run.appendfsync === appendfsync)
  const meanOf = (loads: readonly ClaimLoad[]): ClaimLoad => ({
    claimsPerSecond: mean(loads.map((load) => load.claimsPerSecond)),
    p50Ms: mean(loads.map((load) => load.p50Ms)),
    p99Ms: mean(loads.map((load) => load.p99Ms)),
  })
  return { closedLoop: meanOf(at.map((run) => run.closedLoop)), roundTrip: meanOf(at.map((run) => run.roundTrip)) }
}
