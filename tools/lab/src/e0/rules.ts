import type { BusyProcess } from '../environment.ts'
import type { GeneratorStep } from '../measures.ts'
import { type ClockReference, noisyProcesses } from '../quiet.ts'
import { mean } from '../statistics.ts'

export const queueWaitLimitMs = 1

export function namedLoops(processes: readonly BusyProcess[], loops: readonly number[], processors: number): number {
  const halfCore = 100 / processors / 2
  return noisyProcesses(processes).filter((process) => loops.includes(process.pid) && process.percentOfMachine >= halfCore).length
}

export function poolPasses({ failures, worstQueueWaitP99Ms }: GeneratorStep): boolean {
  return failures === 0 && worstQueueWaitP99Ms < queueWaitLimitMs
}

interface JudgedStep {
  noise: readonly string[]
  clock: number
}

export async function abba<Level extends string, Step extends JudgedStep>(
  a: Level,
  b: Level,
  firstIs: string | null,
  step: (level: Level, reference: ClockReference | null) => Promise<Step>,
): Promise<Step[]> {
  const first = await step(a, null)
  const reference = firstIs !== null && first.noise.length === 0 ? { clock: first.clock, from: firstIs } : null
  return [first, await step(b, reference), await step(b, reference), await step(a, reference)]
}

export function levelMeans<Step>(
  steps: readonly Step[],
  atLevel: (step: Step) => boolean,
  numbers: Record<string, (step: Step) => number>,
): Record<string, number> {
  const at = steps.filter(atLevel)
  return Object.fromEntries(Object.entries(numbers).map(([name, read]) => [name, mean(at.map(read))]))
}
