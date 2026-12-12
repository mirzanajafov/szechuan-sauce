import { setTimeout as sleep } from 'node:timers/promises'
import { type CpuSet, cpuSets, dockerInfo, imageIds, windowsEnvironment } from '../environment.ts'
import { currentEpoch } from '../epoch.ts'
import { laptop, run } from '../host.ts'
import { numberIn } from '../json.ts'
import { withLab } from '../lab.ts'
import { progress, readSummaries, writeRaw, writeSummary } from '../output.ts'
import { quietLimits } from '../quiet.ts'
import { startCounterSampler } from '../samplers.ts'
import { cleaningUp } from '../settle.ts'
import { client, images, seriesSplit, settleMs } from '../system.ts'
import { type Timed, timed } from '../timed.ts'
import { heldOpen, refuseNoise, refuseUnlessSetUp, sampleSeconds, watchQuiet } from '../watch.ts'
import {
  apiCheckInput,
  apiCheckScript,
  checksOf,
  coreSecondsPer,
  counterMeans,
  distributionOf,
  hashRateOf,
  opensslNoise,
  opensslSpeedLine,
  opensslSpeedOf,
  shaExtensionsOf,
  shaExtensionsOff,
  solvesOf,
  solveTimesMs,
} from './bench.ts'

const usage = 'usage: e5/main.ts [--rehearsal]'
const [flag] = process.argv.slice(2)
const rehearsal = flag === '--rehearsal'
if (flag !== undefined && !rehearsal) throw new Error(usage)

const settings = { solveChallenges: 100, checkSolutions: 10, checkRounds: 10_000, hashSeconds: 10, opensslSeconds: 30, joinsCosted: 1000 }
const opensslLimits = { leastCpuShare: 0.97, siblingBusyPercentBelow: 10 }
const counterSeconds = 1

await refuseUnlessSetUp('e5', "the laptop isn't set up for E5", rehearsal)

const opensslPath = (await run('cmd', ['/c', 'where', 'openssl'])).split(/\r?\n/)[0]?.trim()
if (!opensslPath) throw new Error('openssl is not on the PATH')
const opensslVersion = (await run(opensslPath, ['version', '-a'])).trim()
const opensslVersionWithoutSha = (await run(opensslPath, ['version', '-a'], { environment: shaExtensionsOff })).trim()
if (!shaExtensionsOf(opensslVersion) || shaExtensionsOf(opensslVersionWithoutSha))
  throw new Error(`${opensslPath} has to report the SHA extensions on by default and off under ${JSON.stringify(shaExtensionsOff)}`)

const processors = (await cpuSets()).toSorted((a, b) => a.processor - b.processor)
const pCore = processors.find((set) => set.processor === 0)
const eCore = processors.at(-1)
if (!pCore || !eCore || pCore.efficiencyClass <= eCore.efficiencyClass)
  throw new Error(`processor 0 has to be of a higher efficiency class than the last processor, and the CPU sets read ${JSON.stringify(processors)}`)

const number = rehearsal ? null : Math.max(0, ...readSummaries('e5', 'e5-').map((summary) => numberIn(summary, 'number'))) + 1

const passes = await withLab(seriesSplit, async (lab) => {
  const environment = await windowsEnvironment()
  const docker = await dockerInfo(laptop)
  const [vCpu] = lab.split.clientVcpus
  if (vCpu === undefined) throw new Error('the series split has no client vCPU to run the solver on')
  const oneCorePercent = 100 / environment.logicalProcessors
  const watch = watchQuiet()
  const steps: unknown[] = []
  const judged = async <T extends Timed>(
    step: string,
    measured: T,
    { ownWindowsPercent = 0, ownNoise = [], clock }: { ownWindowsPercent?: number; ownNoise?: readonly string[]; clock?: number } = {},
  ) => {
    const { stats, setup, noise } = await watch.judge(measured, null, ownWindowsPercent)
    const result = { ...measured, clock: clock ?? stats.processorPerformanceMean, ownWindowsPercentTakenOff: ownWindowsPercent, noise: [...noise, ...ownNoise] }
    steps.push({ step, ...result })
    refuseNoise('the laptop changed during E5', setup, rehearsal)
    return result
  }
  const bench = (cpus: string, args: readonly string[]) => client(laptop, cpus, images.loadgen, ['node', 'src/pow-bench.ts', ...args])

  const opensslPass = async (step: string, set: CpuSet, preimageBytes: number, environmentOverride?: NodeJS.ProcessEnv) => {
    const siblings = processors.filter((other) => other.core === set.core && other.processor !== set.processor)
    const sampler = startCounterSampler(
      'processor',
      [
        `\\Processor Information(${String(set.group)},${String(set.processor)})\\% Processor Performance`,
        `\\Processor(${String(set.processor)})\\% Processor Time`,
        `\\Processor(${String(set.processor)})\\% DPC Time`,
        `\\Processor(${String(set.processor)})\\% Interrupt Time`,
        ...siblings.map((sibling) => `\\Processor(${String(sibling.processor)})\\% Processor Time`),
      ],
      counterSeconds,
      (sample) => sample,
    )
    try {
      const line = opensslSpeedLine(opensslPath, set.processor, settings.opensslSeconds, preimageBytes)
      const measured = await timed(async () =>
        opensslSpeedOf(await run('cmd', [line], { verbatim: true, ...(environmentOverride && { environment: environmentOverride }) }), preimageBytes),
      )
      sampler.checkSince(measured.startedAt)
      const [clock = Number.NaN, busyPercent = Number.NaN, dpcPercent = Number.NaN, interruptPercent = Number.NaN, ...siblingsBusy] = counterMeans(
        sampler.samples,
        measured,
        counterSeconds * 1000,
      )
      const cpuShare = measured.cpuSeconds / settings.opensslSeconds
      return await judged(
        step,
        {
          ...measured,
          processor: set.processor,
          efficiencyClass: set.efficiencyClass,
          cpuShare,
          busyPercent,
          dpcPercent,
          interruptPercent,
          siblings: siblings.map((sibling, index) => ({ processor: sibling.processor, busyPercent: siblingsBusy[index] ?? Number.NaN })),
        },
        { ownWindowsPercent: cpuShare * oneCorePercent, ownNoise: opensslNoise(cpuShare, siblingsBusy, opensslLimits), clock },
      )
    } finally {
      await sampler.stop()
    }
  }

  return cleaningUp(async () => {
    await sleep(settleMs)
    const { before, settle } = await watch.quietBefore('e5', rehearsal)
    const [firstVmReading] = watch.readings().vm
    if (!firstVmReading) throw new Error('the VM sampler had no reading by the time the lab settled')

    const solved = await judged('solve', await heldOpen(async () => solvesOf(await bench(String(vCpu), ['solve', String(settings.solveChallenges)]))))
    progress('solves done')
    const checkInput = apiCheckInput(solved, settings.checkSolutions, settings.checkRounds)
    const checked = await judged(
      'API check',
      await heldOpen(async () => checksOf(await client(laptop, String(vCpu), images.api, ['node', '--input-type=module', '-e', apiCheckScript], checkInput))),
    )
    const nodeOne = await judged(
      'node hash, one vCPU',
      await heldOpen(async () => hashRateOf(await bench(String(vCpu), ['hash', String(settings.hashSeconds), '1']))),
    )
    const nodeEvery = await judged(
      'node hash, every vCPU at once',
      await heldOpen(async () => hashRateOf(await bench(lab.split.cpusets.unpinned, ['hash', String(settings.hashSeconds), String(docker.cpus)]))),
    )
    progress('checks and node hashes done')

    const pCorePass = await opensslPass('openssl, P-core', pCore, solved.preimageBytes)
    const pCoreWithoutSha = await opensslPass('openssl, P-core, SHA extensions off', pCore, solved.preimageBytes, shaExtensionsOff)
    const eCorePass = await opensslPass('openssl, E-core', eCore, solved.preimageBytes)
    progress('openssl done')

    const scriptMs = solveTimesMs(solved.solves, pCorePass.hashesPerSecond)
    const judgedSteps = [solved, checked, nodeOne, nodeEvery, pCorePass, pCoreWithoutSha, eCorePass]
    const summary = {
      number,
      epoch: currentEpoch,
      commit: lab.commit,
      environment: {
        ...environment,
        docker,
        images: await imageIds(laptop, [images.loadgen, images.api]),
        vmUptimeSecondsWhenTheWatchStarted: firstVmReading.uptimeSeconds,
        processors,
      },
      settings: { ...settings, vCpu, cpusets: lab.split.cpusets, counterSeconds, opensslLimits, sampleSeconds, quietLimits },
      before,
      settle,
      work: { difficulty: solved.difficulty, subPuzzles: solved.subPuzzles, preimageBytes: solved.preimageBytes },
      openssl: { path: opensslPath, version: opensslVersion, versionWithoutSha: opensslVersionWithoutSha },
      solves: {
        challenges: solved.solves,
        hashes: distributionOf(solved.solves.map((solve) => solve.hashes)),
        pureJsOneVcpuMs: distributionOf(solved.solves.map((solve) => solve.ms)),
        clock: solved.clock,
        ownWindowsPercentTakenOff: solved.ownWindowsPercentTakenOff,
        noise: solved.noise,
      },
      apiCheck: { solutions: settings.checkSolutions, ...checked },
      nodeHashesPerSecond: { oneVcpu: nodeOne, everyVcpuAtOnce: nodeEvery },
      opensslHashesPerSecond: { pCore: pCorePass, pCoreWithoutSha, eCore: eCorePass },
      script: {
        hashesPerSecond: pCorePass.hashesPerSecond,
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
