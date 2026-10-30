import { setTimeout as sleep } from 'node:timers/promises'
import { connectionsPerInstance } from '@szechuan/loadgen'
import { dockerInfo, imageIds, windowsEnvironment } from '../environment.ts'
import { laptop } from '../host.ts'
import { withLab } from '../lab.ts'
import { closedLoopThroughput, createReferenceTable, generatorStep, referenceCell, referenceRate } from '../measures.ts'
import { progress, writeRaw, writeSummary } from '../output.ts'
import { noiseDuring, quietLimits } from '../quiet.ts'
import { cleaningUp } from '../settle.ts'
import { apiOrigins, clientVcpus, containers, cpusets, defaultDatabase, images, postgresSettings, removeApps, startApis, startPostgres } from '../system.ts'
import { timed } from '../timed.ts'
import { refuseNoise, sampleSeconds, settleMs, setupNoise, watchQuiet } from '../watch.ts'
import { g3 } from './g3.ts'
import { plantedInterference } from './planted.ts'

const usage = 'usage: e0/main.ts [--rehearsal]'
const [flag] = process.argv.slice(2)
const rehearsal = flag === '--rehearsal'
if (flag !== undefined && !rehearsal) throw new Error(usage)

const pool = { apiInstances: 2, ratePerVcpu: 2000, larger: 1024, queueWaitLimitMs: 1 }
const walLevels = ['replica', 'logical']

refuseNoise("the laptop isn't set up for E0", await setupNoise(laptop), rehearsal)

const passes = await withLab(async (lab) => {
  const watch = watchQuiet()
  const judged = async <T extends object>(measure: () => Promise<T>) => {
    const measured = await timed(measure)
    return { ...measured, noise: noiseDuring(watch.quietIn(measured)) }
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

    const generator = await judged(() => g3(lab))
    progress('G3 done')

    await startApis(laptop, pool.apiInstances, defaultDatabase, cpusets.system)
    const poolOf = (size: number) =>
      generatorStep(laptop, clientVcpus, pool.ratePerVcpu * clientVcpus.length, apiOrigins(pool.apiInstances), size / clientVcpus.length)
    const pools = await judged(async () => ({
      coldStart: await poolOf(connectionsPerInstance),
      chosen: await poolOf(connectionsPerInstance),
      larger: await poolOf(pool.larger),
    }))
    await removeApps(laptop)
    const poolPasses = pools.chosen.failures === 0 && pools.chosen.worstQueueWaitP99Ms < pool.queueWaitLimitMs
    progress('pools done')

    const wal = []
    for (const walLevel of walLevels) {
      await laptop.docker(['rm', '-f', containers.postgres])
      await startPostgres(laptop, cpusets.system, { ...postgresSettings, wal_level: walLevel })
      wal.push(
        await judged(async () => {
          const calibration = await closedLoopThroughput(laptop, cpusets.clients)
          return { walLevel, calibration, ...(await referenceCell(laptop, referenceRate(calibration), cpusets.clients)) }
        }),
      )
    }
    progress('wal levels done')

    const quietSteps = [generator, pools, ...wal].every(({ noise }) => noise.length === 0)
    const plantedPasses = Object.values(planted).every((window) => window.passes)
    const summary = {
      commit: lab.commit,
      environment: { ...(await windowsEnvironment()), docker: await dockerInfo(laptop), images: await imageIds(laptop, Object.values(images)) },
      settings: { postgres: postgresSettings, cpusets, sampleSeconds, quietLimits, pool },
      before,
      planted,
      g3: generator,
      pool: { ...pools, passes: poolPasses },
      walLevels: wal,
      passes: plantedPasses && generator.passes && poolPasses && quietSteps,
    }
    if (rehearsal) writeRaw('e0', `e0-rehearsal-${String(Date.now())}`, summary)
    else writeSummary('e0', 'e0', summary)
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
