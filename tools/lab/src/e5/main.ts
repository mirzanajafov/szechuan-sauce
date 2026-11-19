import { setTimeout as sleep } from 'node:timers/promises'
import { dockerInfo, imageIds, windowsEnvironment, wslVmStartedAt } from '../environment.ts'
import { laptop, run } from '../host.ts'
import { numberIn } from '../json.ts'
import { withLab } from '../lab.ts'
import { progress, readSummaries, writeRaw, writeSummary } from '../output.ts'
import { quietLimits } from '../quiet.ts'
import { cleaningUp } from '../settle.ts'
import { client, images, seriesSplit, settleMs } from '../system.ts'
import { type Timed, timed } from '../timed.ts'
import { refuseNoise, refuseUnlessSetUp, sampleSeconds, shortestJudgedMs, watchQuiet } from '../watch.ts'
import {
  checksOf,
  coreSecondsPer,
  distributionOf,
  hashRateOf,
  opensslHashRateOf,
  opensslSpeedArgs,
  scriptSolveTimesMs,
  shaExtensionsOf,
  shaExtensionsOff,
  solvesOf,
} from './bench.ts'

const usage = 'usage: e5/main.ts [--rehearsal]'
const [flag] = process.argv.slice(2)
const rehearsal = flag === '--rehearsal'
if (flag !== undefined && !rehearsal) throw new Error(usage)

const settings = { solveChallenges: 100, verifyRounds: 10_000, hashSeconds: 10, opensslSeconds: 30, pCore: 0, joinsCosted: 1000 }

await refuseUnlessSetUp('e5', "the laptop isn't set up for E5", rehearsal)
const number = rehearsal ? null : Math.max(0, ...readSummaries('e5', 'e5-').map((summary) => numberIn(summary, 'number'))) + 1

const passes = await withLab(seriesSplit, async (lab) => {
  const environment = await windowsEnvironment()
  const docker = await dockerInfo(laptop)
  const vmStartedAt = await wslVmStartedAt()
  const [vCpu] = lab.split.clientVcpus
  if (vCpu === undefined) throw new Error('the series split has no client vCPU to run the solver on')
  const eCore = environment.logicalProcessors - 1
  const oneCorePercent = 100 / environment.logicalProcessors
  const watch = watchQuiet()
  const steps: unknown[] = []
  const judged = async <T extends Timed>(step: string, measured: T, ownWindowsPercent = 0) => {
    const { setup, noise } = await watch.judge(measured, null, ownWindowsPercent)
    const result = { ...measured, ownWindowsPercentTakenOff: ownWindowsPercent, noise }
    steps.push({ step, ...result })
    refuseNoise('the laptop changed during E5', setup, rehearsal)
    return result
  }
  const heldOpen = <T>(measure: () => Promise<T>) =>
    timed(async () => {
      const heldUntil = Date.now() + shortestJudgedMs
      const measured = await measure()
      await sleep(Math.max(0, heldUntil - Date.now()))
      return measured
    })
  const bench = (cpu: number, args: readonly string[]) => client(laptop, String(cpu), images.loadgen, ['node', 'src/pow-bench.ts', ...args])

  return cleaningUp(async () => {
    await sleep(settleMs)
    const before = await watch.noiseBefore()
    refuseNoise("the laptop isn't quiet", before, rehearsal)

    const solved = await judged('solve', await heldOpen(async () => solvesOf(await bench(vCpu, ['solve', String(settings.solveChallenges)]))))
    progress('solves done')
    const checked = await judged('verify', await heldOpen(async () => checksOf(await bench(vCpu, ['verify', String(settings.verifyRounds)]))))
    const nodeOne = await judged('node hash, one vCPU', await heldOpen(async () => hashRateOf(await bench(vCpu, ['hash', String(settings.hashSeconds)]))))
    const nodeEvery = await judged(
      'node hash, every vCPU',
      await heldOpen(async () => {
        const rates = await Promise.all(Array.from({ length: docker.cpus }, (_, cpu) => bench(cpu, ['hash', String(settings.hashSeconds)]).then(hashRateOf)))
        return { vCpus: rates.length, hashesPerSecond: rates.reduce((sum, rate) => sum + rate.hashesPerSecond, 0) }
      }),
    )
    progress('node hashes done')

    const opensslPath = (await run('cmd', ['/c', 'where', 'openssl'])).split(/\r?\n/)[0]?.trim() ?? ''
    const opensslVersion = await run('openssl', ['version', '-a'])
    const opensslPass = async (step: string, processor: number, environmentOverride?: NodeJS.ProcessEnv) =>
      judged(
        step,
        await timed(async () => ({
          processor,
          hashesPerSecond: opensslHashRateOf(
            await run('cmd', opensslSpeedArgs(processor, settings.opensslSeconds, solved.preimageBytes), undefined, environmentOverride),
            solved.preimageBytes,
          ),
        })),
        oneCorePercent,
      )
    const pCore = await opensslPass('openssl, P-core', settings.pCore)
    const pCoreWithoutSha = await opensslPass('openssl, P-core, SHA extensions off', settings.pCore, shaExtensionsOff)
    const eCoreRate = await opensslPass('openssl, E-core', eCore)
    progress('openssl done')

    const scriptMs = scriptSolveTimesMs(solved.solves, pCore.hashesPerSecond)
    const judgedSteps = [solved, checked, nodeOne, nodeEvery, pCore, pCoreWithoutSha, eCoreRate]
    const summary = {
      number,
      commit: lab.commit,
      environment: {
        ...environment,
        docker,
        images: await imageIds(laptop, [images.loadgen]),
        wslVmUpForMs: vmStartedAt === null ? null : solved.startedAt - vmStartedAt,
      },
      settings: { ...settings, eCore, vCpu, cpusets: lab.split.cpusets, sampleSeconds, quietLimits },
      before,
      work: { difficulty: solved.difficulty, subPuzzles: solved.subPuzzles, preimageBytes: solved.preimageBytes },
      openssl: { path: opensslPath, version: opensslVersion.trim(), shaExtensions: shaExtensionsOf(opensslVersion) },
      solves: {
        challenges: solved.solves,
        hashes: distributionOf(solved.solves.map((solve) => solve.hashes)),
        pureJsOneVcpuMs: distributionOf(solved.solves.map((solve) => solve.ms)),
        ownWindowsPercentTakenOff: solved.ownWindowsPercentTakenOff,
        noise: solved.noise,
      },
      check: checked,
      nodeHashesPerSecond: { oneVcpu: nodeOne, everyVcpu: nodeEvery },
      opensslHashesPerSecond: { pCore, pCoreWithoutSha, eCore: eCoreRate },
      script: {
        hashesPerSecond: pCore.hashesPerSecond,
        solveTimesMs: scriptMs,
        distribution: distributionOf(scriptMs),
        coreSecondsPerJoinsCosted: coreSecondsPer(settings.joinsCosted, scriptMs),
      },
      passes: judgedSteps.every(({ noise }) => noise.length === 0),
    }
    if (number === null) writeRaw('e5', `e5-rehearsal-${String(Date.now())}`, summary)
    else writeSummary('e5', `e5-${String(number)}`, summary)
    return summary.passes
  }, [
    () => watch.stop(),
    (stoppedBy) => {
      writeRaw('e5', `e5-${String(number ?? 'rehearsal')}-raw-${String(Date.now())}`, { stoppedBy: stoppedBy ?? null, steps, ...watch.readings() })
      return Promise.resolve()
    },
  ])
})
progress(passes ? 'E5 passed' : 'E5 failed')
process.exitCode = passes ? 0 : 1
