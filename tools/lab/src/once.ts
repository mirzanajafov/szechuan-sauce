import { parseArgs } from 'node:util'
import { positive, share, swarmLeadRefusal } from '@szechuan/loadgen'
import { type Fault, faultPhases, faults } from './faults.ts'
import { timesFit } from './injection.ts'
import { landingOf } from './kills.ts'
import { excusedByOutage, isRedisRestart, outageTasksOf, shutdownMsOf } from './redis-restarts.ts'
import { laptop } from './host.ts'
import { type Lab, withLab } from './lab.ts'
import { progress } from './output.ts'
import {
  approaches,
  capacityPlan,
  dropPlan,
  judgedVerdict,
  type LabApproach,
  type Outcome,
  type Plan,
  problems,
  reportedVerdict,
  needsRedis,
  runPlan,
  unsampledRedisDrop,
  wrongBecause,
} from './runs.ts'
import { cpuSplit, isBotMutant, seriesSplit } from './system.ts'
import { traceSettings } from './trace.ts'

const usage = `usage: once.ts drop <approach> <burst> <stock> [--fault ${faults.join('|')} [--at <ms after the start>[,<ms>]]] [--proxied] [--room --rate <admissions a second> --early-share <share of the humans arriving before the start> [--arrival-order]] [--fleet 20|1000 [--swarm-lead-ms <ms under the hammer's 2000>, without --room]] [--limits] [--mutant M12|M13|M14|M15, each once, with --limits, and M14 with --room] [--no-slot-sampler, redis only and with no fault, proxy, fleet, limits or mutant] [--eight-client-vcpus] [--trace] | once.ts capacity <approach other than naive> <rate> [--eight-client-vcpus] [--trace]`

function parsedArgs() {
  try {
    return parseArgs({
      options: {
        fault: { type: 'string' },
        at: { type: 'string' },
        proxied: { type: 'boolean' },
        'no-slot-sampler': { type: 'boolean' },
        room: { type: 'boolean' },
        rate: { type: 'string' },
        'early-share': { type: 'string' },
        'arrival-order': { type: 'boolean' },
        fleet: { type: 'string' },
        'swarm-lead-ms': { type: 'string' },
        limits: { type: 'boolean' },
        mutant: { type: 'string', multiple: true },
        'eight-client-vcpus': { type: 'boolean' },
        trace: { type: 'boolean' },
      },
      allowPositionals: true,
    })
  } catch (error) {
    throw new Error(usage, { cause: error })
  }
}

const { values, positionals } = parsedArgs()
const split = values['eight-client-vcpus'] ? cpuSplit(8) : seriesSplit
const [kind, approachArg, sizeArg, stockArg, ...rest] = positionals
const approach = approaches.find((known): known is LabApproach => known === approachArg)
const fault = faults.find((known): known is Fault => known === values.fault)
const faultAtMs = values.at?.split(',').map((time) => (/^\d+$/.test(time) ? Number(time) : Number.NaN))
const timedAsTaken = faultAtMs === undefined || (fault !== undefined && timesFit(fault, faultAtMs))
const unsampled = values['no-slot-sampler'] === true
const roomed = values.room === true
const admissionRate = roomed ? positive(values.rate, usage) : undefined
const roomOptionsTogether = roomed === (values.rate !== undefined) && roomed === (values['early-share'] !== undefined)
const earlyShare = roomed ? share(values['early-share'], usage) : undefined
const arrivalOrder = values['arrival-order'] === true
const traced = values.trace === true
const fleetAddresses = ([20, 1000] as const).find((addresses) => String(addresses) === values.fleet)
const swarmLeadMs = values['swarm-lead-ms'] === undefined ? undefined : positive(values['swarm-lead-ms'], usage)
const defenses = values.limits === true ? ({ limits: true, proofOfWork: true } as const) : undefined
const named = values.mutant ?? []
const mutants = [...new Set(named)].filter(isBotMutant)
const mutantsFit = mutants.length === named.length && (mutants.length === 0 || defenses !== undefined) && (!mutants.includes('M14') || roomed)
const botsOrLimits = values.fleet !== undefined || values['swarm-lead-ms'] !== undefined || defenses !== undefined || mutants.length > 0
const redisOnly =
  approach !== undefined &&
  ((fault !== undefined &&
    isRedisRestart(fault) &&
    !needsRedis({ approach, ...(admissionRate !== undefined && { admissionRate }), ...(defenses && { defenses }) })) ||
    (unsampled && approach !== 'redis'))
const undisturbedIfUnsampled = !unsampled || (values.fault === undefined && values.proxied === undefined)
const asDrop =
  kind === 'drop' &&
  rest.length === 0 &&
  (values.fault === undefined || fault !== undefined) &&
  timedAsTaken &&
  roomOptionsTogether &&
  (!arrivalOrder || roomed) &&
  (values.fleet === undefined || fleetAddresses !== undefined) &&
  (swarmLeadMs === undefined || (fleetAddresses !== undefined && !roomed && swarmLeadRefusal(swarmLeadMs) === undefined)) &&
  mutantsFit &&
  !(unsampled && (roomed || botsOrLimits)) &&
  !redisOnly &&
  undisturbedIfUnsampled
const asCapacity =
  kind === 'capacity' &&
  approach !== 'naive' &&
  stockArg === undefined &&
  values.fault === undefined &&
  faultAtMs === undefined &&
  !roomed &&
  !arrivalOrder &&
  values.rate === undefined &&
  values.proxied === undefined &&
  !unsampled &&
  !botsOrLimits
if (!approach || !(asDrop || asCapacity)) throw new Error(usage)
const size = positive(sizeArg, usage)
const proxied = values.proxied === true || fault === 'postgres-slowed'
const drop = () => ({
  ...dropPlan(approach, size, positive(stockArg, usage)),
  ...(admissionRate !== undefined && { admissionRate }),
  ...(earlyShare !== undefined && { earlyShare }),
  ...(arrivalOrder && { lineOrder: 'arrival' as const }),
  ...(fleetAddresses !== undefined && { fleet: { addresses: fleetAddresses, ...(swarmLeadMs !== undefined && { swarmLeadMs }) } }),
  ...(defenses && { defenses }),
  ...(mutants.length > 0 && { mutants }),
})
const timed = faultAtMs && { faultAtMs }
const disturbedDrop = (): Plan => (proxied ? { ...drop(), proxied, ...(fault && { fault }), ...timed } : { ...drop(), ...(fault && { fault }), ...timed })
const plan: Plan = !asDrop ? capacityPlan(approach, size) : unsampled ? unsampledRedisDrop(size, positive(stockArg, usage)) : disturbedDrop()

function report(lab: Lab, outcome: Outcome): void {
  const { run, metrics } = outcome
  const invalid = problems(run, metrics)
  const wrong = wrongBecause(judgedVerdict(plan, run))
  console.log(
    JSON.stringify(
      {
        commit: lab.commit,
        cpusets: lab.split.cpusets,
        plan,
        trace: run.setup.traced ? traceSettings : null,
        ...(run.setup.solveTimes && { solveTimes: run.setup.solveTimes }),
        ...(run.setup.scriptSolveTimes && { scriptSolveTimes: run.setup.scriptSolveTimes }),
        database: run.database,
        startsAt: new Date(run.startsAt).toISOString(),
        invalid,
        wrong,
        verdict: reportedVerdict(run.verdict),
        faultLog: run.faultLog,
        landings: run.faultLog?.downtimes.map(landingOf) ?? [],
        ...faultPhases(plan, run),
        ...(run.faultLog?.outage && { redisShutdownMs: shutdownMsOf(run.faultLog.outage) }),
        excusedTickFailures: excusedByOutage(run.faultLog?.outage ?? null, run.tickFailures, outageTasksOf(run.setup)),
        path: run.path,
        reconciler: run.reconciler,
        metrics,
      },
      null,
      2,
    ),
  )
  process.exitCode = invalid.length === 0 && wrong.length === 0 ? 0 : 1
}

await withLab(
  split,
  async (lab) => {
    progress(`lab up at ${lab.commit}`)
    report(lab, await runPlan(laptop, lab, 'once', plan, traced))
  },
  [plan],
)
