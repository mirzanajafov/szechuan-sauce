import { positive } from '@szechuan/loadgen'
import { laptop } from './host.ts'
import { type Lab, withLab } from './lab.ts'
import { lagged } from './metrics.ts'
import { progress } from './results.ts'
import { type Approach, approaches, type CapacityPlan, capacityCell, type DropPlan, dropRun, type Run } from './runs.ts'

const usage = 'usage: once.ts drop <approach> <burst> <stock> | once.ts capacity <approach> <rate>'
const [kind, approachArg, sizeArg, stockArg] = process.argv.slice(2)
const approach = approaches.find((known): known is Approach => known === approachArg)
if (!approach || (kind !== 'drop' && kind !== 'capacity')) throw new Error(usage)
const size = positive(sizeArg, usage)
const poolSize = 20
const plan: DropPlan | CapacityPlan =
  kind === 'drop' ? { approach, burst: size, stock: positive(stockArg, usage), poolSize } : { approach, rate: size, poolSize }

function report(lab: Lab, { run, metrics }: { run: Run; metrics: { scheduleLagP99Ms: number } }): void {
  const { violations, ...verdict } = run.verdict
  const invalid = [...lagged(metrics), ...run.stopped.map((state) => `container ${state}`)]
  console.log(
    JSON.stringify(
      {
        commit: lab.commit,
        plan,
        database: run.database,
        startsAt: new Date(run.startsAt).toISOString(),
        invalid,
        verdict: { ...verdict, violations: violations.length, firstViolations: violations.slice(0, 20) },
        metrics,
      },
      null,
      2,
    ),
  )
  process.exitCode = invalid.length > 0 || (plan.approach !== 'naive' && violations.length > 0) ? 1 : 0
}

await withLab(async (lab) => {
  progress(`lab up at ${lab.commit}`)
  report(lab, 'burst' in plan ? await dropRun(laptop, lab, 'once', plan) : await capacityCell(laptop, lab, 'once', plan))
})
