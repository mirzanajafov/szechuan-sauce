import { setTimeout as sleep } from 'node:timers/promises'
import { databaseUrl, ensureMigratedDatabase } from '@szechuan/db'
import { connectionsPerInstance } from '@szechuan/loadgen'
import { laptop, runWithCue } from '../host.ts'
import { constantRateScript, type K6Run, parseK6Run } from '../k6.ts'
import type { Lab } from '../lab.ts'
import { keptEveryInstanceInTurn, parseRateRun, type RateRun } from '../rate-run.ts'
import { createDrop } from '../runs.ts'
import { appOrigin, client, clientCommand, containers, images, removeApps, startApis } from '../system.ts'

const rate = 300
const medianGapShare = 0.1
const medianGapFloorMs = 0.15
const warmUpMs = 2000
const durationMs = 20_000
const database = 'g3'
const probe = (path: string) => [
  'node',
  'src/rate.ts',
  appOrigin('api', 1),
  path,
  String(rate),
  String(warmUpMs),
  String(durationMs),
  String(connectionsPerInstance),
]

async function stalledRun(clients: string): Promise<RateRun> {
  const output = await runWithCue('docker', clientCommand(laptop, clients, images.loadgen, probe('/health')), 'recording', async () => {
    await sleep(4000)
    await laptop.docker(['pause', containers.api(1)])
    try {
      await sleep(1000)
    } finally {
      await laptop.docker(['unpause', containers.api(1)])
    }
  })
  return parseRateRun(output, [appOrigin('api', 1)])
}

export function g3Report(path: string, k6: K6Run, ours: RateRun, stall: RateRun) {
  const gapMs = Math.abs(ours.medianMs - k6.medianMs)
  const allowedGapMs = Math.max(k6.medianMs * medianGapShare, medianGapFloorMs)
  const caught = stall.records.filter(([scheduledAt, endedAt]) => endedAt - scheduledAt > 200)
  const finishes = caught.map(([, endedAt]) => endedAt)
  const latencies = caught.map(([scheduledAt, endedAt]) => endedAt - scheduledAt)
  const longestMs = Math.max(...latencies)
  const finishSpreadMs = Math.max(...finishes) - Math.min(...finishes)
  const constantRatePasses = gapMs <= allowedGapMs && ours.failures === 0 && keptEveryInstanceInTurn(ours) && k6.failed === 0 && k6.dropped === 0
  const stallPasses = stall.failures === 0 && keptEveryInstanceInTurn(stall) && caught.length > rate * 0.7 && longestMs > 800 && finishSpreadMs < 150
  return {
    passes: constantRatePasses && stallPasses,
    constantRate: {
      path,
      rate,
      k6MedianMs: k6.medianMs,
      oursMedianMs: ours.medianMs,
      gap: gapMs / k6.medianMs,
      gapMs,
      allowedGapMs,
      ourFailures: ours.failures,
      ourMarkedOut: ours.markedOut,
      ourHealthChecks: ours.healthChecks,
      k6Failures: k6.failed,
      k6Dropped: k6.dropped,
      passes: constantRatePasses,
      ourScheduleLagP99Ms: ours.scheduleLagP99Ms,
    },
    plantedStall: {
      caught: caught.length,
      longestMs,
      shortestMs: Math.min(...latencies),
      finishSpreadMs,
      failures: stall.failures,
      markedOut: stall.markedOut,
      healthChecks: stall.healthChecks,
      passes: stallPasses,
    },
  }
}

export async function g3(lab: Lab) {
  const { cpusets } = lab.split
  await ensureMigratedDatabase(lab.admin, database)
  await startApis(laptop, 1, database, cpusets.system)
  const drop = await createDrop(databaseUrl(lab.admin, database), { approach: 'update', stock: 1, holdSeconds: 10, sellingSeconds: 86_400 })
  const path = `/drops/${String(drop.id)}`
  const startedAt = Date.now()
  const k6 = parseK6Run(
    await client(
      laptop,
      cpusets.clients,
      images.k6,
      ['run', '--quiet', '-e', `URL=${appOrigin('api', 1)}${path}`, '-'],
      constantRateScript(rate, warmUpMs, durationMs),
    ),
  )
  const ours = parseRateRun(await client(laptop, cpusets.clients, images.loadgen, probe(path)), [appOrigin('api', 1)])
  const stall = await stalledRun(cpusets.clients)
  const endedAt = Date.now()
  await removeApps(laptop)
  return { ...g3Report(path, k6, ours, stall), startedAt, endedAt }
}
