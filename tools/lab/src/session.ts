import { setTimeout as sleep } from 'node:timers/promises'
import { anchorDrift, anchorNumbers, type PastSession, pastSession, referenceAnchor, rotated } from './anchor.ts'
import { dockerInfo, imageIds, windowsEnvironment } from './environment.ts'
import { laptop } from './host.ts'
import { type Lab, withLab } from './lab.ts'
import { closedLoopThroughput, createReferenceTable, measureFloors, referenceCell } from './measures.ts'
import { progress, readSummaries, writeRaw, writeSummary } from './output.ts'
import { noiseBefore, noiseDuring, quietDuring, quietLimits, type QuietStats, setupNoise } from './quiet.ts'
import { asExpected, type Plan, problems, reportedVerdict, runPlan } from './runs.ts'
import { startVmSampler, startWindowsSampler, vmSamples } from './samplers.ts'
import { type Series, series } from './series.ts'
import { cleaningUp } from './settle.ts'
import { containers, cpusets, defaultDatabase, images, label, labCgroup, postgresSettings, removeApps, startApis, startRedis } from './system.ts'
import type { Timed } from './timed.ts'

const usage = 'usage: session.ts <series> [--rehearsal]'
const [name = '', flag] = process.argv.slice(2)
const chosen = series[name]
const rehearsal = flag === '--rehearsal'
if (!chosen || (flag !== undefined && !rehearsal)) throw new Error(usage)

const sampleSeconds = 5
const settleMs = 30_000
const retries = rehearsal ? 0 : 3

function requireQuiet(what: string, noise: readonly string[]): void {
  if (noise.length > 0 && !rehearsal) throw new Error(`${what}: ${noise.join('; ')}`)
}

interface Attempt {
  database: string
  problems: string[]
  quiet: QuietStats
}

async function session(lab: Lab, measured: Series, number: number | null, past: readonly PastSession[]) {
  const windows = startWindowsSampler(sampleSeconds)
  const vm = startVmSampler({ name: containers.sampler, label, image: images.postgres, cgroup: labCgroup }, sampleSeconds)
  let sessionClock: number | undefined

  const quietIn = (window: Timed) => {
    windows.checkSince(window.startedAt)
    vm.checkSince(window.startedAt)
    return quietDuring(windows.samples, vmSamples(vm.samples), window, sampleSeconds * 1000)
  }

  const attempt = async (plan: Plan) => {
    const attempts: Attempt[] = []
    for (;;) {
      const outcome = await runPlan(laptop, lab, name, plan)
      const quiet = quietIn(outcome.run.load)
      const setup = await setupNoise(laptop)
      requireQuiet('the laptop changed during the session', setup)
      const found = [...problems(outcome), ...noiseDuring(quiet, sessionClock), ...setup]
      if (found.length === 0) sessionClock ??= quiet.processorPerformanceMean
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
    const pressure = vmSamples(vm.samples).at(-1)
    if (!pressure) throw new Error('the VM sampler had no reading by the time the lab settled')
    const before = await noiseBefore(laptop, pressure)
    requireQuiet("the laptop isn't quiet", before)
    const floors = await measureFloors(laptop, cpusets.clients)
    const calibration = await closedLoopThroughput(laptop, cpusets.clients)
    const reference = await referenceCell(laptop, Math.round(calibration / 2), cpusets.clients)
    const floorsQuiet = quietIn({ startedAt: floors.fsync.startedAt, endedAt: reference.endedAt })
    const floorsNoise = noiseDuring(floorsQuiet)
    requireQuiet("the floors weren't measured quietly", floorsNoise)
    await removeApps(laptop)
    await laptop.docker(['rm', '-f', containers.redis])
    progress('floors measured')

    const anchor = await attempt(measured.anchor)
    const cells = []
    for (const plan of rotated(measured.cells, past.filter(({ stood }) => stood).length)) cells.push(await attempt(plan))

    const numbers = anchorNumbers(anchor.outcome)
    const first = referenceAnchor(past, numbers)
    const drift = anchorDrift(first, numbers)
    const runs = [anchor, ...cells].map(({ plan, attempts, outcome }) => ({
      plan,
      attempts,
      used: attempts.at(-1)?.problems.length === 0,
      asExpected: asExpected(plan.approach, outcome.run.verdict),
      verdict: reportedVerdict(outcome.run.verdict),
      metrics: outcome.metrics,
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
      floorsQuiet: { stats: floorsQuiet, noise: floorsNoise },
      anchor: { numbers, first, drift },
      runAgain: drift.length > 0 || runs.some((run) => !run.used || !run.asExpected),
      runs,
    }
  }, [() => windows.stop(), () => vm.stop()])
}

await withLab(async (lab) => {
  const past = readSummaries(name, 'session-').map(pastSession)
  const number = rehearsal ? null : Math.max(0, ...past.map(({ session }) => session)) + 1
  progress(`lab up at ${lab.commit}, ${rehearsal ? 'a rehearsal' : `session ${String(number)}`} of ${name}`)
  const summary = await session(lab, chosen, number, past)
  if (number === null) writeRaw(name, `session-rehearsal-${String(Date.now())}`, summary)
  else writeSummary(name, `session-${String(number)}`, summary)
  progress(summary.runAgain ? 'this session has to be run again' : 'written')
  process.exitCode = summary.runAgain ? 1 : 0
})
