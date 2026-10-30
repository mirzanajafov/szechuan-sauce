import { positive } from '@szechuan/loadgen'
import { laptop } from './host.ts'
import { type Lab, withLab } from './lab.ts'
import { invalidity, type Requests } from './metrics.ts'
import { progress } from './results.ts'
import { type Approach, approaches, type CapacityPlan, capacityCell, type DropPlan, dropRun, requireHumans, type Run } from './runs.ts'

const usage = 'usage: once.ts drop <approach> <burst> <stock> | once.ts capacity <approach other than naive> <rate>'
const [kind, approachArg, sizeArg, stockArg, ...rest] = process.argv.slice(2)
const approach = approaches.find((known): known is Approach => known === approachArg)
const asDrop = kind === 'drop' && rest.length === 0
const asCapacity = kind === 'capacity' && approach !== 'naive' && stockArg === undefined
if (!approach || !(asDrop || asCapacity)) throw new Error(usage)
const size = positive(sizeArg, usage)
const poolSize = 20
const plan: DropPlan | CapacityPlan = asDrop ? { approach, burst: size, stock: positive(stockArg, usage), poolSize } : { approach, rate: size, poolSize }

requireHumans(plan)

function report(lab: Lab, { run, metrics }: { run: Run; metrics: { scheduleLagP99Ms: number; requests: Requests } }): void {
  const { violations, ...verdict } = run.verdict
  const invalid = [...invalidity(metrics), ...run.stopped.map((state) => `container ${state}`)]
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
  const asExpected = plan.approach === 'naive' ? violations.length > 0 : violations.length === 0
  process.exitCode = invalid.length === 0 && asExpected ? 0 : 1
}

await withLab(async (lab) => {
  progress(`lab up at ${lab.commit}`)
  report(lab, 'burst' in plan ? await dropRun(laptop, lab, 'once', plan) : await capacityCell(laptop, lab, 'once', plan))
})
