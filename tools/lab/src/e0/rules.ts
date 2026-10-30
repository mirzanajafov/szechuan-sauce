import type { BusyProcess } from '../environment.ts'
import type { GeneratorStep } from '../measures.ts'
import { noisyProcesses } from '../quiet.ts'

export const queueWaitLimitMs = 1

export function namedLoops(processes: readonly BusyProcess[], loops: readonly number[], processors: number): number {
  const halfCore = 100 / processors / 2
  return noisyProcesses(processes).filter((process) => loops.includes(process.pid) && process.percentOfMachine >= halfCore).length
}

export function poolPasses({ failures, worstQueueWaitP99Ms }: GeneratorStep): boolean {
  return failures === 0 && worstQueueWaitP99Ms < queueWaitLimitMs
}
