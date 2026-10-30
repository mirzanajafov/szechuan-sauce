import { setTimeout as sleep } from 'node:timers/promises'
import { fields } from '@szechuan/loadgen'
import { anchorDrift, anchorNumbers, anchorOf, rotated } from './anchor.ts'
import { dockerInfo, imageIds, windowsEnvironment } from './environment.ts'
import { laptop } from './host.ts'
import { type Lab, withLab } from './lab.ts'
import { closedLoopThroughput, createReferenceTable, measureFloors, referenceCell } from './measures.ts'
import { committedSummaries, progress, writeRaw, writeSummary } from './output.ts'
import { noiseBefore, noiseDuring, quietDuring, quietLimits, type QuietStats } from './quiet.ts'
import { type Outcome, type Plan, problems, runPlan } from './runs.ts'
import { startVmSampler, startWindowsSampler, vmSamples } from './samplers.ts'
import { type Series, series } from './series.ts'
import { cleaningUp } from './settle.ts'
import { containers, cpusets, defaultDatabase, images, label, labCgroup, postgresSettings, removeApps, startApis, startRedis } from './system.ts'

const usage = 'usage: session.ts <series> [--rehearsal]'
const [name = '', flag] = process.argv.slice(2)
const chosen = series[name]
const rehearsal = flag === '--rehearsal'
if (!chosen || (flag !== undefined && !rehearsal)) throw new Error(usage)

const sampleSeconds = 5
const settleMs = 30_000
const retries = rehearsal ? 0 : 3

interface Attempt {
  database: string
  problems: string[]
  quiet: QuietStats
}

function summarized(outcome: Outcome) {
  const { violations, ...verdict } = outcome.run.verdict
  return { verdict: { ...verdict, violations: violations.length, firstViolations: violations.slice(0, 20) }, metrics: outcome.metrics }
}

async function session(lab: Lab, measured: Series, number: number | null) {
  const windows = startWindowsSampler(sampleSeconds)
  const vm = startVmSampler({ name: containers.sampler, label, image: images.postgres, cgroup: labCgroup }, sampleSeconds)
  let sessionClock: number | undefined

  const attempt = async (plan: Plan) => {
    const attempts: Attempt[] = []
    for (;;) {
      const outcome = await runPlan(laptop, lab, name, plan)
      windows.checkSince(outcome.run.load.startedAt)
      vm.checkSince(outcome.run.load.startedAt)
      const quiet = quietDuring(windows.samples, vmSamples(vm.samples), outcome.run.load, sampleSeconds * 1000)
      sessionClock ??= quiet.processorPerformanceMean
      const found = [...problems(outcome), ...noiseDuring(quiet, sessionClock)]
      attempts.push({ database: outcome.run.database, problems: found, quiet })
      progress(`${JSON.stringify(plan)}: ${found.length === 0 ? 'valid' : found.join('; ')}`)
      if (found.length === 0 || attempts.length > retries) return { plan, attempts, outcome }
    }
  }

  return cleaningUp(async () => {
    await startRedis(laptop, cpusets.system)
    await createReferenceTable(laptop)
    await startApis(laptop, 1, defaultDatabase, cpusets.system)
    await sleep(settleMs)
    const before = await noiseBefore(laptop, vmSamples(vm.samples).at(-1) ?? { cpuSome: 100, ioSome: 100 })
    if (before.length > 0 && !rehearsal) throw new Error(`the laptop isn't quiet: ${before.join('; ')}`)
    const floors = await measureFloors(laptop, cpusets.clients)
    const calibration = await closedLoopThroughput(laptop, cpusets.clients)
    const reference = await referenceCell(laptop, Math.round(calibration / 2), cpusets.clients)
    await removeApps(laptop)
    progress('floors measured')

    const anchor = await attempt(measured.anchor)
    const cells = []
    for (const plan of rotated(measured.cells, (number ?? 1) - 1)) cells.push(await attempt(plan))

    const numbers = anchorNumbers(anchor.outcome)
    const firstSession = committedSummaries(name, 'session-').find((summary) => fields(summary)?.session === 1)
    const first = number === 1 ? numbers : firstSession === undefined ? undefined : anchorOf(firstSession)
    const drift = first ? anchorDrift(first, numbers) : ['the series has no first session to compare with']
    const naiveOversold = cells.some(({ plan, outcome }) => plan.approach === 'naive' && outcome.run.verdict.maxOversell > 0)
    const runs = [anchor, ...cells].map(({ plan, attempts, outcome }) => ({
      plan,
      attempts,
      used: attempts.at(-1)?.problems.length === 0,
      ...summarized(outcome),
    }))
    return {
      series: name,
      session: number,
      commit: lab.commit,
      environment: { ...(await windowsEnvironment()), docker: await dockerInfo(laptop), images: await imageIds(laptop, Object.values(images)) },
      settings: { postgres: postgresSettings, cpusets, sampleSeconds, quietLimits },
      before,
      floors,
      reference: { calibration, ...reference },
      anchor: { numbers, first: first ?? null, drift },
      naiveOversold,
      runAgain: drift.length > 0 || !naiveOversold || runs.some((run) => !run.used),
      runs,
    }
  }, [() => windows.stop(), () => vm.stop()])
}

await withLab(async (lab) => {
  const number = rehearsal ? null : committedSummaries(name, 'session-').length + 1
  progress(`lab up at ${lab.commit}, ${rehearsal ? 'a rehearsal' : `session ${String(number)}`} of ${name}`)
  const summary = await session(lab, chosen, number)
  if (number === null) writeRaw(name, `session-rehearsal-${String(Date.now())}`, summary)
  else writeSummary(name, `session-${String(number)}`, summary)
  progress(summary.runAgain ? 'this session has to be run again' : 'written')
  process.exitCode = summary.runAgain ? 1 : 0
})
