import { setTimeout as sleep } from 'node:timers/promises'
import { databaseUrl, ensureMigratedDatabase, withClient } from '@szechuan/db'
import { committedCode, dockerInfo } from './environment.ts'
import { laptop, runWithCue } from './host.ts'
import { buildFromCommit, removeImages } from './images.ts'
import { constantRateScript, type K6Run, parseK6Run } from './k6.ts'
import { holdingLab } from './lock.ts'
import { parseRateRun, type RateRun } from './rate-run.ts'
import { allSucceeded, cleaningUp } from './settle.ts'
import {
  adminUrl,
  apiOrigin,
  client,
  clientCommand,
  containers,
  cpusets,
  createNetwork,
  images,
  removeSystem,
  requireLayout,
  startApis,
  startPostgres,
} from './system.ts'

const rate = 300
const warmUpMs = 2000
const durationMs = 20_000
const database = 'g3'
const probe = (path: string) => ['node', 'src/rate.ts', apiOrigin(1), path, String(rate), String(warmUpMs), String(durationMs)]

async function createDrop(url: string): Promise<number> {
  const { rows } = await withClient(url, (db) =>
    db.query<{ id: string }>(
      "INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds) VALUES ('g3', 1, 'update', false, now(), now(), now() + interval '1 day', 10) RETURNING id",
    ),
  )
  const created = rows[0]
  if (!created) throw new Error('inserting the drop returned no id')
  return Number(created.id)
}

async function stalledRun(): Promise<RateRun> {
  const output = await runWithCue('docker', clientCommand(cpusets.clients, images.loadgen, probe('/health')), 'recording', async () => {
    await sleep(4000)
    await laptop.docker(['pause', containers.api(1)])
    try {
      await sleep(1000)
    } finally {
      await laptop.docker(['unpause', containers.api(1)])
    }
  })
  return parseRateRun(output)
}

function report(commit: string, path: string, k6: K6Run, ours: RateRun, stall: RateRun) {
  const medianGap = Math.abs(ours.medianMs - k6.medianMs) / k6.medianMs
  const caught = stall.records.filter(([scheduledAt, endedAt]) => endedAt - scheduledAt > 200)
  const finishes = caught.map(([, endedAt]) => endedAt)
  const latencies = caught.map(([scheduledAt, endedAt]) => endedAt - scheduledAt)
  const constantRatePasses = medianGap <= 0.1 && ours.failures === 0 && k6.failed === 0 && k6.dropped === 0
  const stallPasses = stall.failures === 0 && caught.length > rate * 0.7 && Math.max(...latencies) > 800 && Math.max(...finishes) - Math.min(...finishes) < 150
  return {
    commit,
    passes: constantRatePasses && stallPasses,
    constantRate: {
      path,
      rate,
      k6MedianMs: k6.medianMs,
      oursMedianMs: ours.medianMs,
      gap: medianGap,
      ourFailures: ours.failures,
      k6Failures: k6.failed,
      k6Dropped: k6.dropped,
      passes: constantRatePasses,
      ourScheduleLagP99Ms: ours.scheduleLagP99Ms,
    },
    plantedStall: {
      caught: caught.length,
      longestMs: Math.max(...latencies),
      shortestMs: Math.min(...latencies),
      finishSpreadMs: Math.max(...finishes) - Math.min(...finishes),
      failures: stall.failures,
      passes: stallPasses,
    },
  }
}

const result = await holdingLab(async () => {
  const commit = await committedCode()
  requireLayout(await dockerInfo(laptop))
  await removeSystem(laptop)
  return cleaningUp(async () => {
    await allSucceeded([buildFromCommit('api', commit), buildFromCommit('loadgen', commit)])
    await createNetwork(laptop)
    await startPostgres(laptop, { cpus: cpusets.system, published: true })
    const admin = await adminUrl(laptop)
    await ensureMigratedDatabase(admin, database)
    await startApis(laptop, 1, database, cpusets.system)
    const path = `/drops/${String(await createDrop(databaseUrl(admin, database)))}`
    const k6 = parseK6Run(
      await client(
        laptop,
        cpusets.clients,
        images.k6,
        ['run', '--quiet', '-e', `URL=${apiOrigin(1)}${path}`, '-'],
        constantRateScript(rate, warmUpMs, durationMs),
      ),
    )
    const ours = parseRateRun(await client(laptop, cpusets.clients, images.loadgen, probe(path)))
    return report(commit, path, k6, ours, await stalledRun())
  }, [() => removeSystem(laptop), () => removeImages(laptop, [images.api, images.loadgen])])
})
process.exitCode = result.passes ? 0 : 1
console.log(JSON.stringify(result, null, 2))
