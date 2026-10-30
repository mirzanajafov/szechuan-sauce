import { setTimeout as sleep } from 'node:timers/promises'
import { connectionsPerInstance, connectionsPerShard, fields } from '@szechuan/loadgen'
import { dockerInfo, imageIds, windowsEnvironment } from '../environment.ts'
import { laptop } from '../host.ts'
import { withLab } from '../lab.ts'
import { calibratedReferenceCell, createReferenceTable, generatorStep } from '../measures.ts'
import { progress, readSummaries, writeRaw, writeSummary } from '../output.ts'
import { noiseDuring, quietLimits } from '../quiet.ts'
import { cleaningUp } from '../settle.ts'
import { mean } from '../statistics.ts'
import { apiOrigins, clientVcpus, containers, cpusets, defaultDatabase, images, postgresSettings, removeApps, startApis, startPostgres } from '../system.ts'
import { type Timed, timed } from '../timed.ts'
import { refuseNoise, sampleSeconds, settleMs, setupNoise, watchQuiet } from '../watch.ts'
import { g3 } from './g3.ts'
import { plantedInterference } from './planted.ts'

const usage = 'usage: e0/main.ts [--rehearsal]'
const [flag] = process.argv.slice(2)
const rehearsal = flag === '--rehearsal'
if (flag !== undefined && !rehearsal) throw new Error(usage)

const pool = { apiInstances: 2, ratePerVcpu: 2000, larger: 1024, queueWaitLimitMs: 1 }

function e0Number(summary: unknown): number {
  const number = fields(summary)?.number
  if (typeof number !== 'number') throw new Error('an E0 summary lacks its number')
  return number
}

refuseNoise("the laptop isn't set up for E0", await setupNoise(laptop), rehearsal)
const number = rehearsal ? null : Math.max(0, ...readSummaries('e0', 'e0-').map(e0Number)) + 1

const passes = await withLab(async (lab) => {
  const watch = watchQuiet()
  const judged = async <T extends Timed>(measured: T, clock?: number) => {
    refuseNoise('the laptop changed during E0', await setupNoise(laptop), rehearsal)
    const stats = watch.quietIn(measured)
    return { ...measured, clock: stats.processorPerformanceMean, noise: noiseDuring(stats, clock) }
  }

  return cleaningUp(async () => {
    await createReferenceTable(laptop)
    await startApis(laptop, 1, defaultDatabase, cpusets.system)
    await sleep(settleMs)
    const before = await watch.noiseBefore(laptop)
    refuseNoise("the laptop isn't quiet", before, rehearsal)
    const planted = await plantedInterference(watch)
    await removeApps(laptop)
    progress('planted interference done')

    const generator = await judged(await g3(lab))
    progress('G3 done')

    await startApis(laptop, pool.apiInstances, defaultDatabase, cpusets.system)
    const poolOf = (size: number) =>
      generatorStep(laptop, clientVcpus, pool.ratePerVcpu * clientVcpus.length, apiOrigins(pool.apiInstances), connectionsPerShard(size, clientVcpus.length))
    const pools = await judged(
      await timed(async () => ({
        coldStart: await poolOf(connectionsPerInstance),
        chosen: await poolOf(connectionsPerInstance),
        larger: await poolOf(pool.larger),
      })),
    )
    await removeApps(laptop)
    const poolPasses = pools.chosen.failures === 0 && pools.chosen.worstQueueWaitP99Ms < pool.queueWaitLimitMs
    progress('pools done')

    const atWalLevel = async (walLevel: string, clock?: number) => {
      await laptop.docker(['stop', containers.postgres])
      await laptop.docker(['rm', containers.postgres])
      await startPostgres(laptop, cpusets.system, { ...postgresSettings, wal_level: walLevel })
      const measured = await timed(async () => ({ walLevel, ...(await calibratedReferenceCell(laptop, cpusets.clients)) }))
      return judged(measured, clock)
    }
    const firstReplica = await atWalLevel('replica')
    const walRuns = [
      firstReplica,
      await atWalLevel('logical', firstReplica.clock),
      await atWalLevel('logical', firstReplica.clock),
      await atWalLevel('replica', firstReplica.clock),
    ]
    const atLevel = (walLevel: string) => {
      const runs = walRuns.filter((run) => run.walLevel === walLevel)
      return { throughput: mean(runs.map((run) => run.throughput)), openLoopP50Ms: mean(runs.map((run) => run.openLoop.p50Ms)) }
    }
    progress('wal levels done')

    const quietSteps = [generator, pools, ...walRuns].every(({ noise }) => noise.length === 0)
    const plantedPasses = Object.values(planted).every((window) => window.passes)
    const summary = {
      number,
      commit: lab.commit,
      environment: { ...(await windowsEnvironment()), docker: await dockerInfo(laptop), images: await imageIds(laptop, Object.values(images)) },
      settings: { postgres: postgresSettings, cpusets, sampleSeconds, quietLimits, pool },
      before,
      planted,
      g3: generator,
      pool: { ...pools, passes: poolPasses },
      walLevels: { runs: walRuns, replica: atLevel('replica'), logical: atLevel('logical') },
      passes: plantedPasses && generator.passes && poolPasses && quietSteps,
    }
    if (number === null) writeRaw('e0', `e0-rehearsal-${String(Date.now())}`, summary)
    else writeSummary('e0', `e0-${String(number)}`, summary)
    return summary.passes
  }, [
    () => watch.stop(),
    () => {
      writeRaw('e0', `e0-raw-${String(Date.now())}`, watch.readings())
      return Promise.resolve()
    },
  ])
})
progress(passes ? 'E0 passed' : 'E0 failed')
process.exitCode = passes ? 0 : 1
