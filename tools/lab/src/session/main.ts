import { setTimeout as sleep } from 'node:timers/promises'
import { busiestWindowsProcesses, dockerInfo, imageIds, windowsEnvironment } from '../environment.ts'
import { laptop } from '../host.ts'
import { type Lab, withLab } from '../lab.ts'
import { closedLoopThroughput, createReferenceTable, measureFloors, referenceCell } from '../measures.ts'
import { progress, readSummaries, writeRaw, writeSummary } from '../output.ts'
import { noiseDuring, powerNoise, pressureNoise, processNoise, quietDuring, quietLimits, turboNoise } from '../quiet.ts'
import { asExpected, type Plan, problems, reportedVerdict, runPlan } from '../runs.ts'
import { startVmSampler, startWindowsSampler, vmSamples } from '../samplers.ts'
import { cleaningUp } from '../settle.ts'
import {
  containers,
  cpusets,
  defaultDatabase,
  foreignContainers,
  images,
  labVmSampler,
  postgresSettings,
  removeApps,
  startApis,
  startRedis,
} from '../system.ts'
import type { Timed } from '../timed.ts'
import { anchorDrift, anchorNumbers, type Attempt, type PastSession, pastSession, referenceAnchor, rotated, tryAgain } from './rules.ts'
import { type Series, series } from './series.ts'

const usage = 'usage: session/main.ts <series> [--rehearsal]'
const [name = '', flag] = process.argv.slice(2)
const chosen = series.get(name)
const rehearsal = flag === '--rehearsal'
if (!chosen || (flag !== undefined && !rehearsal)) throw new Error(usage)

const sampleSeconds = 5
const settleMs = 30_000
const retries = rehearsal ? 0 : 3

async function setupNoise(): Promise<string[]> {
  const [environment, foreign] = await Promise.all([windowsEnvironment(), foreignContainers(laptop)])
  return [...powerNoise(environment), ...turboNoise(environment), ...foreign.map((container) => `container ${container} is running`)]
}

function requireQuiet(what: string, noise: readonly string[]): void {
  if (noise.length > 0 && !rehearsal) throw new Error(`${what}: ${noise.join('; ')}`)
}

async function session(lab: Lab, planned: Series, number: number | null, past: readonly PastSession[]): Promise<boolean> {
  const windows = startWindowsSampler(sampleSeconds)
  const vm = startVmSampler(labVmSampler, sampleSeconds)
  const tried: (Attempt & { plan: Plan })[] = []
  let sessionClock: number | undefined

  const quietIn = (window: Timed) => {
    windows.checkSince(window.startedAt)
    vm.checkSince(window.startedAt)
    return quietDuring(windows.samples, vmSamples(vm.samples), window, sampleSeconds * 1000)
  }

  const measureE0 = async () => {
    await startRedis(laptop, cpusets.system)
    await createReferenceTable(laptop)
    await startApis(laptop, 1, defaultDatabase, cpusets.system)
    await sleep(settleMs)
    const pressure = vmSamples(vm.samples).at(-1)
    if (!pressure) throw new Error('the VM sampler had no reading by the time the lab settled')
    const before = [...(await setupNoise()), ...processNoise(await busiestWindowsProcesses()), ...pressureNoise(pressure)]
    requireQuiet("the laptop isn't quiet", before)
    const floors = await measureFloors(laptop, cpusets.clients)
    const calibration = await closedLoopThroughput(laptop, cpusets.clients)
    const reference = await referenceCell(laptop, Math.round(calibration / 2), cpusets.clients)
    const quiet = quietIn({ startedAt: floors.fsync.startedAt, endedAt: reference.endedAt })
    const noise = noiseDuring(quiet)
    requireQuiet("the floors weren't measured quietly", noise)
    await removeApps(laptop)
    await laptop.docker(['rm', '-f', containers.redis])
    return { before, floors, reference: { calibration, ...reference }, floorsQuiet: { stats: quiet, noise } }
  }

  const attempt = async (plan: Plan) => {
    const attempts: Attempt[] = []
    for (;;) {
      const { run, ...measured } = await runPlan(laptop, lab, name, plan)
      const quiet = quietIn(run.load)
      const setup = await setupNoise()
      const found = [...problems(run, measured.metrics), ...noiseDuring(quiet, sessionClock), ...setup]
      const verdict = reportedVerdict(run.verdict)
      const expected = asExpected(plan.approach, run.verdict)
      const judged = { database: run.database, problems: found, asExpected: expected, verdict, quiet }
      attempts.push(judged)
      tried.push({ plan, ...judged })
      requireQuiet('the laptop changed during the session', setup)
      if (found.length === 0 && expected) sessionClock ??= quiet.processorPerformanceMean
      const reasons = [...found, ...(expected ? [] : ["the verdict isn't what this approach gives"])]
      progress(`${JSON.stringify(plan)}: ${reasons.length === 0 ? 'valid' : reasons.join('; ')}`)
      if (!tryAgain(attempts, retries)) return { plan, attempts, used: found.length === 0, asExpected: expected, verdict, measured }
      await sleep(settleMs)
    }
  }

  return cleaningUp(async () => {
    const e0 = await measureE0()
    progress('floors measured')

    const anchor = await attempt(planned.anchor)
    const numbers = anchorNumbers(anchor.measured)
    const first = referenceAnchor(past, numbers)
    const drift = anchorDrift(first, numbers)
    const anchorStands = drift.length === 0 && anchor.used && anchor.asExpected
    const cells: (typeof anchor)[] = []
    if (anchorStands || rehearsal) {
      for (const plan of rotated(planned.cells, past.filter(({ stood }) => stood).length)) cells.push(await attempt(plan))
    } else {
      progress(`the anchor sends this session back, so its cells don't run${drift.length > 0 ? `: ${drift.join('; ')}` : ''}`)
    }

    const runs = [anchor, ...cells].map(({ measured: { metrics }, ...run }) => ({ ...run, metrics }))
    const summary = {
      series: name,
      session: number,
      commit: lab.commit,
      environment: { ...(await windowsEnvironment()), docker: await dockerInfo(laptop), images: await imageIds(laptop, Object.values(images)) },
      settings: { postgres: postgresSettings, cpusets, sampleSeconds, quietLimits },
      ...e0,
      anchor: { numbers, first, drift },
      runAgain: !anchorStands || runs.some((run) => !run.used || !run.asExpected),
      runs,
    }
    if (number === null) writeRaw(name, `session-rehearsal-${String(Date.now())}`, summary)
    else writeSummary(name, `session-${String(number)}`, summary)
    return summary.runAgain
  }, [
    () => windows.stop(),
    () => vm.stop(),
    () => {
      writeRaw(name, `session-${String(number ?? 'rehearsal')}-raw-${String(Date.now())}`, { tried, windows: windows.samples, vm: vm.samples })
      return Promise.resolve()
    },
  ])
}

requireQuiet("the laptop isn't set up for a session", await setupNoise())

await withLab(async (lab) => {
  const past = readSummaries(name, 'session-').map(pastSession)
  const number = rehearsal ? null : Math.max(0, ...past.map(({ session }) => session)) + 1
  progress(`lab up at ${lab.commit}, ${rehearsal ? 'a rehearsal' : `session ${String(number)}`} of ${name}`)
  const runAgain = await session(lab, chosen, number, past)
  progress(runAgain ? 'this session has to be run again' : 'written')
  process.exitCode = runAgain ? 1 : 0
})
