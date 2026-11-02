import { setTimeout as sleep } from 'node:timers/promises'
import { dockerInfo, imageIds, windowsEnvironment } from '../environment.ts'
import { laptop } from '../host.ts'
import { type Lab, withLab } from '../lab.ts'
import { calibratedReferenceCell, createReferenceTable, measureFloors } from '../measures.ts'
import { progress, readSummaries, writeRaw, writeSummary } from '../output.ts'
import { noiseDuring, quietLimits } from '../quiet.ts'
import { asExpected, type Plan, problems, reportedVerdict, runPlan } from '../runs.ts'
import { cleaningUp } from '../settle.ts'
import { containers, defaultDatabase, images, postgresSettings, removeApps, seriesSplit, startApis, startRedis } from '../system.ts'
import { refuseNoise, sampleSeconds, settleMs, setupNoise, watchQuiet } from '../watch.ts'
import {
  type AnchorNumbers,
  anchorDrift,
  anchorNumbers,
  type Attempt,
  heldAnchor,
  type PastSession,
  pastSession,
  referenceAnchor,
  rotated,
  tryAgain,
} from './rules.ts'
import { type Series, series } from './series.ts'

const usage = 'usage: session/main.ts <series> [--rehearsal]'
const [name = '', flag] = process.argv.slice(2)
const chosen = series.get(name)
const rehearsal = flag === '--rehearsal'
if (!chosen || (flag !== undefined && !rehearsal)) throw new Error(usage)

const retries = rehearsal ? 0 : 3

async function session(lab: Lab, planned: Series, number: number | null, past: readonly PastSession[], held: AnchorNumbers | undefined): Promise<boolean> {
  const { cpusets } = lab.split
  const watch = watchQuiet()
  const tried: (Attempt & { plan: Plan })[] = []
  let sessionClock: number | undefined

  const measureE0 = async () => {
    await startRedis(laptop, cpusets.system)
    await createReferenceTable(laptop)
    await startApis(laptop, 1, defaultDatabase, cpusets.system)
    await sleep(settleMs)
    const before = await watch.noiseBefore()
    refuseNoise("the laptop isn't quiet", before, rehearsal)
    const floors = await measureFloors(laptop, cpusets.clients)
    const reference = await calibratedReferenceCell(laptop, cpusets.clients)
    const quiet = watch.quietIn({ startedAt: floors.fsync.startedAt, endedAt: reference.endedAt })
    const noise = noiseDuring(quiet)
    refuseNoise("the floors weren't measured quietly", noise, rehearsal)
    await removeApps(laptop)
    await laptop.docker(['rm', '-f', containers.redis])
    return { before, floors, reference, floorsQuiet: { stats: quiet, noise } }
  }

  const attempt = async (plan: Plan) => {
    const attempts: Attempt[] = []
    for (;;) {
      const { run, ...measured } = await runPlan(laptop, lab, name, plan)
      const { stats: quiet, setup, noise } = await watch.judge(run.load, sessionClock)
      const found = [...problems(run, measured.metrics), ...noise]
      const verdict = reportedVerdict(run.verdict)
      const expected = asExpected(plan.approach, run.verdict)
      const judged = { database: run.database, problems: found, asExpected: expected, verdict, quiet }
      attempts.push(judged)
      tried.push({ plan, ...judged })
      refuseNoise('the laptop changed during the session', setup, rehearsal)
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
    const first = held ?? referenceAnchor(past, numbers)
    const drift = anchorDrift(first, numbers, planned.anchorFrom ?? name)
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
      anchor: { numbers, first, firstOf: planned.anchorFrom ?? name, drift },
      runAgain: !anchorStands || runs.some((run) => !run.used || !run.asExpected),
      runs,
    }
    if (number === null) writeRaw(name, `session-rehearsal-${String(Date.now())}`, summary)
    else writeSummary(name, `session-${String(number)}`, summary)
    return summary.runAgain
  }, [
    () => watch.stop(),
    () => {
      writeRaw(name, `session-${String(number ?? 'rehearsal')}-raw-${String(Date.now())}`, { tried, ...watch.readings() })
      return Promise.resolve()
    },
  ])
}

refuseNoise("the laptop isn't set up for a session", await setupNoise(), rehearsal)

await withLab(seriesSplit, async (lab) => {
  const past = readSummaries(name, 'session-').map(pastSession)
  const held = chosen.anchorFrom === undefined ? undefined : heldAnchor(chosen.anchorFrom, readSummaries(chosen.anchorFrom, 'session-').map(pastSession))
  const number = rehearsal ? null : Math.max(0, ...past.map(({ session }) => session)) + 1
  progress(`lab up at ${lab.commit}, ${rehearsal ? 'a rehearsal' : `session ${String(number)}`} of ${name}`)
  const runAgain = await session(lab, chosen, number, past, held)
  progress(runAgain ? 'this session has to be run again' : 'written')
  process.exitCode = runAgain ? 1 : 0
})
