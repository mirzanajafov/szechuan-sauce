import { setTimeout as sleep } from 'node:timers/promises'
import { explainedBySteps } from '../clock-steps.ts'
import { dockerInfo, imageIds, windowsEnvironment } from '../environment.ts'
import { faultPhases } from '../faults.ts'
import { laptop } from '../host.ts'
import { type Lab, withLab } from '../lab.ts'
import { calibratedReferenceCell, createReferenceTable, measureFloors } from '../measures.ts'
import { progress, readSummaries, writeRaw, writeSummary } from '../output.ts'
import { type ClockReference, noiseDuring, quietLimits } from '../quiet.ts'
import {
  isDisturbed,
  judgedVerdict,
  type Plan,
  planRefusal,
  problems,
  reportedExplained,
  reportedLogs,
  reportedVerdict,
  runPlan,
  wrongBecause,
} from '../runs.ts'
import { traceSettings } from '../trace.ts'
import { cleaningUp } from '../settle.ts'
import { containers, defaultDatabase, postgresSettings, removeApps, seriesSplit, settleMs, startApis, startRedis } from '../system.ts'
import { refuseNoise, refuseUnlessSetUp, sampleSeconds, watchQuiet } from '../watch.ts'
import {
  afterClosing,
  anchorNumbers,
  anchorReasons,
  capacities,
  cellRole,
  type Attempt,
  clockReference,
  currentEpoch,
  faultReadings,
  firstAnchor,
  heldAnchor,
  inCurrentEpoch,
  judgedAnchor,
  missingSettleLines,
  type PastSession,
  probeReadings,
  pastSession,
  type RunRole,
  runsAgain,
  runsUntilSentBack,
  samplerPairs,
  skippedRuns,
  traceRefusal,
  tryAgain,
} from './rules.ts'
import { capacityLender, heldCapacities, roomApproaches, roomCells, withAdmissionRate } from './room-rates.ts'
import { sessionOptions, sessionUsage } from './options.ts'
import { cellOrder, plansOf, probeOrder, type Series, series } from './series.ts'

const { name, rehearsal, traced } = sessionOptions(process.argv.slice(2))
const chosen = series.get(name)
if (!chosen) throw new Error(sessionUsage)
const misplanned = [...new Set(plansOf(chosen).flatMap((plan) => planRefusal(plan) ?? []))]
if (misplanned.length > 0) throw new Error(`${name} has plans that can't run: ${misplanned.join(', and ')}`)
const trace = traced ? traceSettings : null
const lender = chosen.anchorFrom
const held = lender === undefined ? undefined : heldAnchor(lender, inCurrentEpoch(readSummaries(lender, 'session-').map(pastSession)), rehearsal)

const retries = rehearsal ? 0 : 3

async function session(lab: Lab, planned: Series, number: number | null, past: readonly PastSession[]): Promise<boolean> {
  const { cpusets } = lab.split
  const watch = watchQuiet()
  const tried: (Attempt & { plan: Plan; role: RunRole; clockReference: ClockReference | null })[] = []
  let sessionClock: number | undefined
  let sentBack: string | undefined

  const measureE0 = async () => {
    await startRedis(laptop, cpusets.system)
    await createReferenceTable(laptop)
    await startApis(laptop, 1, defaultDatabase, cpusets.system)
    await sleep(settleMs)
    const { before, settle } = await watch.quietBefore(name, rehearsal)
    const floors = await measureFloors(laptop, cpusets.clients)
    const reference = await calibratedReferenceCell(laptop, cpusets.clients)
    const quiet = watch.quietIn({ startedAt: floors.fsync.startedAt, endedAt: reference.endedAt })
    const noise = noiseDuring(quiet)
    refuseNoise("the floors weren't measured quietly", noise, rehearsal)
    await removeApps(laptop)
    await laptop.docker(['rm', '-f', containers.redis])
    return { before, settle, floors, reference, floorsQuiet: { stats: quiet, noise } }
  }

  const attempt = async (plan: Plan, role: RunRole) => {
    const attempts: Attempt[] = []
    const reference = clockReference(past, role, plan, sessionClock)
    const rated = roomCapacities ? withAdmissionRate(plan, roomCapacities.capacities) : plan
    for (;;) {
      const { run, ...measured } = await runPlan(laptop, lab, name, rated, traced)
      const { stats: quiet, setup, noise } = await watch.judge(run.load, reference)
      const found = [...problems(run, measured.metrics), ...noise]
      const verdict = reportedVerdict(run.verdict)
      const judged = {
        database: run.database,
        problems: found,
        ...judgedVerdict(plan, run),
        verdict,
        ...(rated.kind === 'drop' && rated.admissionRate !== undefined && { admissionRate: rated.admissionRate }),
        quiet,
        wallClock: run.wallClock,
        ...reportedExplained(explainedBySteps(run.verdict, run.wallClock.steps)),
        ...reportedLogs(run),
        ...(run.reconciler !== undefined && { reconciler: run.reconciler }),
        ...(run.faultLog && { faultLog: run.faultLog }),
        ...(run.path && { path: run.path }),
        ...(run.expiry && { expiry: run.expiry }),
        ...faultPhases(plan, run),
      }
      attempts.push(judged)
      tried.push({ plan, role, clockReference: reference, ...judged })
      refuseNoise('the laptop changed during the session', setup, rehearsal)
      const wrong = wrongBecause(judged)
      if (found.length === 0 && wrong.length === 0) sessionClock ??= quiet.processorPerformanceMean
      const reasons = [...found, ...wrong]
      progress(`${JSON.stringify(plan)}: ${reasons.length === 0 ? 'valid' : reasons.join('; ')}`)
      if (!tryAgain(role, attempts, retries)) return { plan, role, clockReference: reference, attempts, used: found.length === 0, measured }
      await sleep(settleMs)
    }
  }

  return cleaningUp(async () => {
    const e0 = await measureE0()
    progress('floors measured')

    const anchor = await attempt(planned.anchor, 'anchor')
    const numbers = anchorNumbers(anchor.measured)
    const first = firstAnchor(name, held, past, numbers)
    const opening = judgedAnchor(first.numbers, { ...anchor, numbers }, `${first.from}'s first session`)
    const anchorStands = anchorReasons(opening).length === 0
    const stood = past.filter((session) => session.stood).length
    const { cells: cellPlans, leftOut: roomCellsLeftOut } = roomCells(cellOrder(planned, stood), roomCapacities)
    const ranCells = anchorStands || rehearsal ? await runsUntilSentBack(cellPlans, (plan) => attempt(plan, cellRole(plan)), rehearsal) : null
    const cells = ranCells?.ran ?? []
    let closing: typeof anchor | undefined
    if (ranCells === null) {
      sentBack = `the anchor sends this session back: ${anchorReasons(opening).join('; ')}`
    } else {
      sentBack = ranCells.sentBack
      if (sentBack === undefined) closing = await attempt(planned.anchor, 'closing anchor')
    }
    if (sentBack !== undefined) progress(`${sentBack}, so the rest of the session doesn't run`)
    const closingAnchor = closing ? judgedAnchor(numbers, { ...closing, numbers: anchorNumbers(closing.measured) }, 'the opening anchor') : null
    const next = afterClosing(closingAnchor, rehearsal)
    if (!next.runProbes && next.sentBack !== undefined) {
      sentBack = next.sentBack
      progress(`${sentBack}, so the rest of the session doesn't run`)
    }
    const probePlans = probeOrder(planned, stood)
    const ranProbes = next.runProbes ? await runsUntilSentBack(probePlans, (plan) => attempt(plan, 'probe'), rehearsal) : null
    const probes = ranProbes?.ran ?? []
    if (ranProbes?.sentBack !== undefined) {
      sentBack = ranProbes.sentBack
      progress(`${sentBack}, so the rest of the session doesn't run`)
    }
    const skipped = skippedRuns({
      cellPlans,
      cellsRan: cells.length,
      anchor: planned.anchor,
      closingRan: closing !== undefined,
      probePlans,
      probesRan: probes.length,
    })

    const ran = [anchor, ...cells, ...(closing ? [closing] : []), ...probes]
    const runs = ran.map(({ measured: { metrics }, ...run }) => ({ ...run, metrics }))
    const runAgain = runsAgain(opening, closingAnchor, runs)
    const summary = {
      series: name,
      session: number,
      epoch: currentEpoch,
      commit: lab.commit,
      environment: { ...(await windowsEnvironment()), docker: await dockerInfo(laptop), images: await imageIds(laptop, lab.images) },
      settings: { postgres: postgresSettings, cpusets, sampleSeconds, quietLimits, trace },
      ...e0,
      anchor: { ...opening, first: first.numbers, firstOf: first.from },
      ...(roomCapacities && { roomCapacities: Object.fromEntries(roomCapacities.capacities), roomCapacitiesFrom: roomCapacities.from }),
      ...(roomCellsLeftOut.length > 0 && { roomCellsLeftOut }),
      closingAnchor,
      runAgain,
      ...(cellPlans.some((plan) => cellRole(plan) === 'unsampled twin') && { samplerPairs: runAgain && !rehearsal ? null : samplerPairs(ran) }),
      ...(cellPlans.some(isDisturbed) && { faults: runAgain && !rehearsal ? null : faultReadings(ran) }),
      ...(planned.anchor.kind === 'capacity' && {
        capacities: runAgain && !rehearsal ? null : capacities(ran),
        probes: runAgain && !rehearsal ? null : probeReadings(ran),
      }),
      ...(ran.some(({ plan }) => plan.approach === 'redis') && { settleLinesMissing: missingSettleLines(ran) }),
      stoppedBy: sentBack ?? null,
      runs,
      skipped,
    }
    if (number === null) writeRaw(name, `session-rehearsal-${String(Date.now())}`, summary)
    else writeSummary(name, `session-${String(number)}`, summary)
    return summary.runAgain
  }, [
    () => watch.stop(),
    (stoppedBy) => {
      writeRaw(name, `session-${String(number ?? 'rehearsal')}-raw-${String(Date.now())}`, {
        stoppedBy: [sentBack, stoppedBy].filter((reason) => reason !== undefined).join(', then ') || null,
        trace,
        tried,
        ...watch.readings(),
      })
      return Promise.resolve()
    },
  ])
}

const summaries = readSummaries(name, 'session-')
const everySession = summaries.map(pastSession)
const epochSessions = inCurrentEpoch(everySession)
const untraceable = traced && !rehearsal ? traceRefusal(name, epochSessions) : undefined
if (untraceable) throw new Error(untraceable)
const approachesInRoom = roomApproaches(plansOf(chosen))
const roomCapacities = approachesInRoom.length > 0 ? heldCapacities(name, approachesInRoom, summaries, readSummaries(capacityLender, 'session-')) : undefined

await refuseUnlessSetUp(name, "the laptop isn't set up for a session", rehearsal)

await withLab(seriesSplit, async (lab) => {
  const number = rehearsal ? null : Math.max(0, ...everySession.map(({ session }) => session)) + 1
  progress(`lab up at ${lab.commit}, ${rehearsal ? 'a rehearsal' : `session ${String(number)}`} of ${name}${traced ? ', traced' : ''}`)
  const runAgain = await session(lab, chosen, number, epochSessions)
  progress(runAgain ? 'this session has to be run again' : 'written')
  process.exitCode = runAgain ? 1 : 0
})
