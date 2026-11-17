import { createReadStream, createWriteStream } from 'node:fs'
import { rm, statfs } from 'node:fs/promises'
import { freemem } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { createGzip } from 'node:zlib'
import { positive } from '@szechuan/loadgen'
import { laptop } from '../host.ts'
import { type Lab, withLab } from '../lab.ts'
import { progress, rawPath, readRaw, writeRaw, writeSummary } from '../output.ts'
import { repo } from '../repo.ts'
import { judgedVerdict, type Outcome, problems, runPlan, wrongBecause } from '../runs.ts'
import { seriesSplit } from '../system.ts'
import { type CampaignLine, type CampaignRecord, isFinding, newRecord, nextIndex, type Pause, recordFrom } from './record.ts'
import { kindName, pathsOf, pathTable } from './paths.ts'
import { campaignRun } from './plan.ts'

const usage = 'usage: campaign/main.ts <seed>'
const [seedArg, ...rest] = process.argv.slice(2)
if (rest.length > 0) throw new Error(usage)
const seed = positive(seedArg, usage)
const experiment = 'campaign'
const name = `campaign-${String(seed)}`
const runsInAll = 200
const leastFreeMemoryMb = 6500
const leastFreeDiskGb = 10
const gateCheckMs = 60_000
const runAgainAfterMs = 60_000

const save = (record: CampaignRecord) => {
  writeRaw(experiment, name, record)
}

async function gateReasons(): Promise<string[]> {
  const freeMemoryMb = freemem() / 1024 ** 2
  const { bavail, bsize } = await statfs(repo)
  const freeDiskGb = (bavail * bsize) / 1024 ** 3
  return [
    ...(freeMemoryMb < leastFreeMemoryMb ? [`${freeMemoryMb.toFixed(0)} MB of memory free, under ${String(leastFreeMemoryMb)}`] : []),
    ...(freeDiskGb < leastFreeDiskGb ? [`${freeDiskGb.toFixed(1)} GB free on the disk, under ${String(leastFreeDiskGb)}`] : []),
  ]
}

async function pausedUntilGatesHold(record: CampaignRecord): Promise<void> {
  let reasons = await gateReasons()
  if (reasons.length === 0) return
  const pause: Pause = { startedAt: new Date().toISOString(), endedAt: null, because: reasons }
  record.pauses.push(pause)
  save(record)
  progress(`paused: ${reasons.join(', ')}`)
  while (reasons.length > 0) {
    await sleep(gateCheckMs)
    reasons = await gateReasons()
  }
  pause.endedAt = new Date().toISOString()
  save(record)
  progress('resumed')
}

async function runWithOneRetry(lab: Lab, record: CampaignRecord, index: number): Promise<Outcome> {
  const { plan } = campaignRun(seed, index)
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runPlan(laptop, lab, experiment, plan)
    } catch (error) {
      const runsAgain = attempt === 1
      record.throws.push({ index, at: new Date().toISOString(), error: String(error), runsAgain })
      save(record)
      if (!runsAgain) throw error
      progress(`run ${String(index)} threw, so it runs once more in ${String(runAgainAfterMs / 1000)} s: ${String(error)}`)
      await sleep(runAgainAfterMs)
      await pausedUntilGatesHold(record)
    }
  }
}

async function gzipped(path: string): Promise<void> {
  await pipeline(createReadStream(path), createGzip(), createWriteStream(`${path}.gz`))
  await rm(path)
}

await withLab(seriesSplit, async (lab) => {
  const saved = readRaw(experiment, name)
  const record = saved === undefined ? newRecord(seed, lab.commit) : recordFrom(saved)
  for (let index = nextIndex(record, lab.commit); index < runsInAll; index += 1) {
    await pausedUntilGatesHold(record)
    const { runSeed, kind, plan } = campaignRun(seed, index)
    const { run, metrics } = await runWithOneRetry(lab, record, index)
    const wrong = wrongBecause(judgedVerdict(plan, run))
    const { violations, maxOversell, unsold, stuck, unknownOutcomes } = run.verdict
    const line: CampaignLine = {
      index,
      runSeed,
      kind,
      faultAtMs: plan.faultAtMs ?? [],
      database: run.database,
      verdict: { violations: violations.length, maxOversell, unsold, stuck, unknownOutcomes },
      wrong,
      problems: problems(run, metrics),
      paths: pathsOf(kind, run),
    }
    record.lines.push(line)
    save(record)
    const found = isFinding(line)
    progress(
      `run ${String(index + 1)} of ${String(runsInAll)}, ${kindName(kind)} at ${line.faultAtMs.join(' and ')} ms: ${found ? 'FOUND' : 'clean'}, ${line.paths.join(', ')}`,
    )
    if (found) {
      process.exitCode = 1
      return
    }
    await gzipped(rawPath(experiment, run.database))
  }
  writeSummary(experiment, name, { ...record, paths: pathTable(record.lines) })
  progress(`campaign ${String(seed)} done`)
})
