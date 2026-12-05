import type { BusyProcess } from '../environment.ts'
import type { GeneratorStep } from '../measures.ts'
import { keptEveryInstanceInTurn } from '../rate-run.ts'
import { heldNow } from '../metrics.ts'
import { type ClockReference, noisyProcesses } from '../quiet.ts'
import type { UncheckedCell } from '../runs.ts'
import { mean } from '../statistics.ts'

export const queueWaitLimitMs = 1

export function namedLoops(processes: readonly BusyProcess[], loops: readonly number[], processors: number): number {
  const halfCore = 100 / processors / 2
  return noisyProcesses(processes).filter((process) => loops.includes(process.pid) && process.percentOfMachine >= halfCore).length
}

export function poolPasses(step: GeneratorStep): boolean {
  return step.failures === 0 && keptEveryInstanceInTurn(step) && step.worstQueueWaitP99Ms < queueWaitLimitMs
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
  numbers: Record<string, (step: Step) => number | null>,
): Record<string, number | null> {
  const at = steps.filter(atLevel)
  return Object.fromEntries(
    Object.entries(numbers).map(([name, read]) => {
      const values = at.map(read)
      const known = values.filter((value) => value !== null)
      return [name, known.length === values.length ? mean(known) : null]
    }),
  )
}

export function walBytesPerPurchase({ loadWalBytes, records }: Pick<UncheckedCell, 'loadWalBytes' | 'records'>): number | null {
  const purchases = records.filter(heldNow).length
  return purchases === 0 || loadWalBytes === null ? null : loadWalBytes / purchases
}
