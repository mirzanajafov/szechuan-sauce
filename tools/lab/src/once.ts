import { positive } from '@szechuan/loadgen'
import { laptop } from './host.ts'
import { type Lab, withLab } from './lab.ts'
import { progress } from './output.ts'
import { approaches, asExpected, capacityPlan, dropPlan, type LabApproach, type Outcome, problems, reportedVerdict, runPlan } from './runs.ts'
import { cpuSplit, seriesSplit } from './system.ts'

const eightClientsFlag = '--eight-client-vcpus'
const usage = `usage: once.ts drop <approach> <burst> <stock> [${eightClientsFlag}] | once.ts capacity <approach other than naive> <rate> [${eightClientsFlag}]`
const args = process.argv.slice(2)
const eightClients = args.at(-1) === eightClientsFlag
const split = eightClients ? cpuSplit(8) : seriesSplit
const [kind, approachArg, sizeArg, stockArg, ...rest] = eightClients ? args.slice(0, -1) : args
const approach = approaches.find((known): known is LabApproach => known === approachArg)
const asDrop = kind === 'drop' && rest.length === 0
const asCapacity = kind === 'capacity' && approach !== 'naive' && stockArg === undefined
if (!approach || !(asDrop || asCapacity)) throw new Error(usage)
const size = positive(sizeArg, usage)
const plan = asDrop ? dropPlan(approach, size, positive(stockArg, usage)) : capacityPlan(approach, size)

function report(lab: Lab, outcome: Outcome): void {
  const { run, metrics } = outcome
  const invalid = problems(run, metrics)
  console.log(
    JSON.stringify(
      {
        commit: lab.commit,
        cpusets: lab.split.cpusets,
        plan,
        database: run.database,
        startsAt: new Date(run.startsAt).toISOString(),
        invalid,
        verdict: reportedVerdict(run.verdict),
        metrics,
      },
      null,
      2,
    ),
  )
  process.exitCode = invalid.length === 0 && asExpected(plan.approach, run.verdict) ? 0 : 1
}

await withLab(split, async (lab) => {
  progress(`lab up at ${lab.commit}`)
  report(lab, await runPlan(laptop, lab, 'once', plan))
})
