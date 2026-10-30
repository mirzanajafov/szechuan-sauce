import { laptop } from './host.ts'
import { type Lab, withLab } from './lab.ts'
import { lagged, type Requests } from './metrics.ts'
import { progress, writeRaw } from './results.ts'
import { type Approach, approaches, capacityCell, dropRun, type Run } from './runs.ts'

const usage = 'usage: once.ts drop <approach> <burst> <stock> | once.ts capacity <approach> <rate>'
const [kind, approachArg, sizeArg, stockArg] = process.argv.slice(2)
const approach = approaches.find((known): known is Approach => known === approachArg)
const size = Number(sizeArg)
const stock = Number(stockArg)
if (
  !approach ||
  !Number.isInteger(size) ||
  size <= 0 ||
  (kind === 'drop' && !(Number.isInteger(stock) && stock > 0)) ||
  (kind !== 'drop' && kind !== 'capacity')
)
  throw new Error(usage)

const poolSize = 20

function report(lab: Lab, plan: object, { run, metrics }: { run: Run; metrics: { requests: Requests } }): void {
  writeRaw('once', run.database, { commit: lab.commit, plan, ...run })
  const { violations, ...verdict } = run.verdict
  const summary = {
    commit: lab.commit,
    plan,
    database: run.database,
    startsAt: new Date(run.startsAt).toISOString(),
    invalid: [...lagged(metrics), ...run.stopped.map((state) => `container ${state}`)],
    verdict: { ...verdict, violations: violations.length, firstViolations: violations.slice(0, 20) },
    metrics,
  }
  console.log(JSON.stringify(summary, null, 2))
}

await withLab(async (lab) => {
  progress(`lab up at ${lab.commit}, template ${lab.template}`)
  if (kind === 'drop') {
    const plan = { approach, burst: size, stock, poolSize }
    report(lab, plan, await dropRun(laptop, lab, plan))
  } else {
    const plan = { approach, rate: size, poolSize }
    report(lab, plan, await capacityCell(laptop, lab, plan))
  }
})
