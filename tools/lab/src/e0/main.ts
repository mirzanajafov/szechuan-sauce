import { setTimeout as sleep } from 'node:timers/promises'
import { connectionsPerInstance, connectionsPerShard } from '@szechuan/loadgen'
import { dockerInfo, imageIds, windowsEnvironment } from '../environment.ts'
import { laptop } from '../host.ts'
import { numberIn } from '../json.ts'
import { withLab } from '../lab.ts'
import { type Appendfsync, calibratedReferenceCell, claimBench, claimScriptCell, createReferenceTable, generatorStep } from '../measures.ts'
import { progress, readSummaries, writeRaw, writeSummary } from '../output.ts'
import { type ClockReference, quietLimits } from '../quiet.ts'
import { capacityPlan, databaseConnectionsOf, uncheckedCapacityCell, uncheckedProblems } from '../runs.ts'
import { cleaningUp } from '../settle.ts'
import { mean } from '../statistics.ts'
import {
  adminUrl,
  apiOrigins,
  containers,
  defaultDatabase,
  images,
  postgresSettings,
  removeApps,
  seriesSplit,
  settleMs,
  startApis,
  startPostgres,
} from '../system.ts'
import { type Timed, timed } from '../timed.ts'
import { refuseNoise, refuseUnlessSetUp, sampleSeconds, watchQuiet } from '../watch.ts'
import { g3 } from './g3.ts'
import { plantedInterference } from './planted.ts'
import { claimMeans, poolPasses, queueWalMeans } from './rules.ts'

type WalLevel = 'replica' | 'logical'

const usage = 'usage: e0/main.ts [--rehearsal]'
const [flag] = process.argv.slice(2)
const rehearsal = flag === '--rehearsal'
if (flag !== undefined && !rehearsal) throw new Error(usage)

const pool = { apiInstances: 2, ratePerVcpu: 2000, larger: 1024 }
const queuePlan = capacityPlan('queue', 4000)

await refuseUnlessSetUp('e0', "the laptop isn't set up for E0", rehearsal)
const number = rehearsal ? null : Math.max(0, ...readSummaries('e0', 'e0-').map((summary) => numberIn(summary, 'number'))) + 1

const passes = await withLab(seriesSplit, async (lab) => {
  const { clientVcpus, cpusets } = lab.split
  const watch = watchQuiet()
  const steps: unknown[] = []
  const judged = async <T extends Timed>(step: string, measured: T, reference: ClockReference | null = null) => {
    const { stats, setup, noise } = await watch.judge(measured, reference)
    const result = { ...measured, clock: stats.processorPerformanceMean, noise }
    steps.push({ step, ...result })
    refuseNoise('the laptop changed during E0', setup, rehearsal)
    return result
  }

  return cleaningUp(async () => {
    await createReferenceTable(laptop)
    await startApis(laptop, 1, defaultDatabase, cpusets.system)
    await sleep(settleMs)
    const before = await watch.noiseBefore()
    refuseNoise("the laptop isn't quiet", before, rehearsal)
    const planted = await plantedInterference(watch)
    steps.push({ step: 'planted', ...planted })
    await removeApps(laptop)
    progress('planted interference done')

    const generator = await judged('g3', await g3(lab))
    progress('G3 done')

    await startApis(laptop, pool.apiInstances, defaultDatabase, cpusets.system)
    const poolOf = (size: number) =>
      generatorStep(laptop, clientVcpus, pool.ratePerVcpu * clientVcpus.length, apiOrigins(pool.apiInstances), connectionsPerShard(size, clientVcpus.length))
    const pools = await judged(
      'pools',
      await timed(async () => ({
        coldStart: await poolOf(connectionsPerInstance),
        chosen: await poolOf(connectionsPerInstance),
        larger: await poolOf(pool.larger),
      })),
    )
    await removeApps(laptop)
    progress('pools done')

    const restartAt = async (walLevel: WalLevel) => {
      await laptop.docker(['stop', containers.postgres])
      await laptop.docker(['rm', containers.postgres])
      await startPostgres(laptop, cpusets.system, { ...postgresSettings, wal_level: walLevel })
    }
    const atWalLevel = async (walLevel: WalLevel, reference: ClockReference | null = null) => {
      await restartAt(walLevel)
      const measured = await timed(async () => ({ walLevel, ...(await calibratedReferenceCell(laptop, cpusets.clients)) }))
      return judged(`wal ${walLevel}`, measured, reference)
    }
    const firstReplica = await atWalLevel('replica')
    const reference = firstReplica.noise.length === 0 ? { clock: firstReplica.clock, from: 'the first reference cell' } : null
    const walRuns = [firstReplica, await atWalLevel('logical', reference), await atWalLevel('logical', reference), await atWalLevel('replica', reference)]
    const atLevel = (walLevel: WalLevel) => {
      const runs = walRuns.filter((run) => run.walLevel === walLevel)
      return { throughput: mean(runs.map((run) => run.throughput)), openLoopP50Ms: mean(runs.map((run) => run.openLoop.p50Ms)) }
    }
    progress('wal levels done')

    const queueAtWalLevel = async (walLevel: WalLevel, reference: ClockReference | null = null) => {
      await restartAt(walLevel)
      const admin = await adminUrl(laptop)
      const measured = await timed(async () => {
        const { cell, metrics } = await uncheckedCapacityCell(laptop, { ...lab, admin }, 'e0', queuePlan)
        return {
          walLevel,
          achieved: metrics.achieved,
          p50Ms: metrics.latency.p50,
          scheduleLagP99Ms: metrics.scheduleLagP99Ms,
          problems: uncheckedProblems(cell, metrics),
        }
      })
      return judged(`queue wal ${walLevel}`, measured, reference)
    }
    const firstQueueReplica = await queueAtWalLevel('replica')
    const queueReference = firstQueueReplica.noise.length === 0 ? { clock: firstQueueReplica.clock, from: 'the first queue cell' } : null
    const queueRuns = [
      firstQueueReplica,
      await queueAtWalLevel('logical', queueReference),
      await queueAtWalLevel('logical', queueReference),
      await queueAtWalLevel('replica', queueReference),
    ]
    progress('queue wal levels done')

    const claimsAt = async (appendfsync: Appendfsync, reference: ClockReference | null = null) =>
      judged(`claims ${appendfsync}`, await timed(() => claimScriptCell(laptop, cpusets, appendfsync)), reference)
    const firstEverysec = await claimsAt('everysec')
    const claimReference = firstEverysec.noise.length === 0 ? { clock: firstEverysec.clock, from: 'the first claim cell' } : null
    const claimRuns = [
      firstEverysec,
      await claimsAt('always', claimReference),
      await claimsAt('always', claimReference),
      await claimsAt('everysec', claimReference),
    ]
    progress('claim script done')

    const quietSteps = [generator, pools, ...walRuns, ...queueRuns, ...claimRuns].every(({ noise }) => noise.length === 0)
    const queueCellsUsable = queueRuns.every(({ problems }) => problems.length === 0)
    const plantedPasses = Object.values(planted).every((window) => window.passes)
    const poolPassed = poolPasses(pools.chosen)
    const summary = {
      number,
      commit: lab.commit,
      environment: { ...(await windowsEnvironment()), docker: await dockerInfo(laptop), images: await imageIds(laptop, Object.values(images)) },
      settings: { postgres: postgresSettings, cpusets, sampleSeconds, quietLimits, pool },
      before,
      planted,
      g3: generator,
      pool: { ...pools, passes: poolPassed },
      walLevels: { runs: walRuns, replica: atLevel('replica'), logical: atLevel('logical') },
      queueWalLevels: {
        plan: queuePlan,
        databaseConnections: databaseConnectionsOf(queuePlan),
        runs: queueRuns,
        replica: queueWalMeans(queueRuns, 'replica'),
        logical: queueWalMeans(queueRuns, 'logical'),
      },
      claimScriptAppendfsync: { benchmark: claimBench, runs: claimRuns, everysec: claimMeans(claimRuns, 'everysec'), always: claimMeans(claimRuns, 'always') },
      passes: plantedPasses && generator.passes && poolPassed && quietSteps && queueCellsUsable,
    }
    if (number === null) writeRaw('e0', `e0-rehearsal-${String(Date.now())}`, summary)
    else writeSummary('e0', `e0-${String(number)}`, summary)
    return summary.passes
  }, [
    () => watch.stop(),
    (stoppedBy) => {
      writeRaw('e0', `e0-${String(number ?? 'rehearsal')}-raw-${String(Date.now())}`, { stoppedBy: stoppedBy ?? null, steps, ...watch.readings() })
      return Promise.resolve()
    },
  ])
})
progress(passes ? 'E0 passed' : 'E0 failed')
process.exitCode = passes ? 0 : 1
