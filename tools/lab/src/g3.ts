import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { constantRateScript, parseK6Run } from './k6.ts'
import { parseRateRun, type RateRun } from './rate-run.ts'

const repo = fileURLToPath(new URL('../../..', import.meta.url))

const rate = 300
const warmUpMs = 2000
const durationMs = 20_000
const stallProbe = 'szechuan-lab-g3-stall'
const lab = ['compose', '-f', 'docker-compose.yml', '-f', 'tools/lab/compose.yml', '--profile', 'lab']
const probe = (target: string, ...options: string[]) => [
  ...lab,
  'run',
  '--rm',
  '-T',
  ...options,
  'loadgen',
  'node',
  'src/rate.ts',
  'http://api:3150',
  target,
  String(rate),
  String(warmUpMs),
  String(durationMs),
]

function docker(args: string[], input?: string): string {
  const result = spawnSync('docker', args, { cwd: repo, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`docker ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function sql(statement: string): string {
  return docker([...lab, 'exec', '-T', 'postgres', 'psql', '-U', 'szechuan', '-d', 'szechuan', '-qtAc', statement]).trim()
}

async function stalledRun(): Promise<RateRun> {
  const stalled = spawn('docker', probe('/health', '--name', stallProbe), { cwd: repo })
  let output = ''
  let errors = ''
  stalled.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
  const recording = new Promise<void>((resolve) => {
    stalled.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.toString()
      if (errors.includes('recording\n')) resolve()
    })
  })
  const exited = new Promise<number | null>((resolve, reject) => {
    stalled.on('close', resolve)
    stalled.on('error', reject)
  })
  try {
    if ((await Promise.race([recording.then(() => 'recording'), exited])) !== 'recording')
      throw new Error(`the stalled run ended before it recorded: ${errors}`)
    await sleep(4000)
    docker([...lab, 'pause', 'api'])
    try {
      await sleep(1000)
    } finally {
      docker([...lab, 'unpause', 'api'])
    }
    const status = await exited
    if (status !== 0) throw new Error(`the stalled run failed with ${String(status)}: ${errors}`)
    return parseRateRun(output)
  } finally {
    if (stalled.exitCode === null) spawnSync('docker', ['rm', '-f', stallProbe], { cwd: repo })
  }
}

docker([...lab, 'up', '-d', '--build', '--wait', 'api'])
docker([...lab, 'build', 'loadgen'])
const dropId = sql(
  "INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds) VALUES ('g3', 1, 'update', false, now(), now(), now() + interval '1 day', 10) RETURNING id",
)
const path = `/drops/${dropId}`

try {
  const k6 = parseK6Run(
    docker([...lab, 'run', '--rm', '-T', '-e', `URL=http://api:3150${path}`, 'k6', 'run', '--quiet', '-'], constantRateScript(rate, warmUpMs, durationMs)),
  )
  const ours = parseRateRun(docker(probe(path)))
  const k6Median = k6.medianMs
  const medianGap = Math.abs(ours.medianMs - k6Median) / k6Median

  const stall = await stalledRun()
  const caught = stall.records.filter(([scheduledAt, endedAt]) => endedAt - scheduledAt > 200)
  const finishes = caught.map(([, endedAt]) => endedAt)
  const latencies = caught.map(([scheduledAt, endedAt]) => endedAt - scheduledAt)

  const constantRatePasses = medianGap <= 0.1 && ours.failures === 0 && k6.failed === 0
  const stallPasses = stall.failures === 0 && caught.length > rate * 0.7 && Math.max(...latencies) > 800 && Math.max(...finishes) - Math.min(...finishes) < 150
  process.exitCode = constantRatePasses && stallPasses ? 0 : 1
  console.log(
    JSON.stringify(
      {
        constantRate: {
          path,
          rate,
          k6MedianMs: k6Median,
          oursMedianMs: ours.medianMs,
          gap: medianGap,
          ourFailures: ours.failures,
          k6Failures: k6.failed,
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
      },
      null,
      2,
    ),
  )
} finally {
  spawnSync('docker', [...lab, 'exec', '-T', 'postgres', 'psql', '-U', 'szechuan', '-d', 'szechuan', '-qtAc', `DELETE FROM drops WHERE id = ${dropId}`], {
    cwd: repo,
  })
}
