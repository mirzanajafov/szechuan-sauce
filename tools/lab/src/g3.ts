import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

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

interface RateRun {
  medianMs: number
  failures: number
  scheduleLagP99Ms: number
  records: [number, number][]
}

function docker(args: string[], input?: string): string {
  const result = spawnSync('docker', args, { cwd: repo, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`docker ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function sql(statement: string): string {
  return docker([...lab, 'exec', '-T', 'postgres', 'psql', '-U', 'szechuan', '-d', 'szechuan', '-qtAc', statement]).trim()
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && name in value ? Object.fromEntries(Object.entries(value))[name] : undefined
}

function numberIn(value: unknown, ...path: string[]): number {
  const found = path.reduce(field, value)
  if (typeof found !== 'number') throw new Error(`no number at ${path.join('.')}`)
  return found
}

function parseRun(output: string): RateRun {
  const parsed: unknown = JSON.parse(output)
  const records = field(parsed, 'records')
  if (!Array.isArray(records)) throw new Error('the generator printed no records')
  return {
    medianMs: numberIn(parsed, 'latencyFromDispatch', 'p50'),
    failures: numberIn(parsed, 'unanswered') + numberIn(parsed, 'notOk'),
    scheduleLagP99Ms: numberIn(parsed, 'scheduleLag', 'p99'),
    records: records.map((record): [number, number] => [numberIn(record, '0'), numberIn(record, '1')]),
  }
}

const scenario = (duration: number, startTime: number) =>
  `{ executor: 'constant-arrival-rate', rate: ${String(rate)}, timeUnit: '1s', duration: '${String(duration)}ms', startTime: '${String(startTime)}ms', preAllocatedVUs: 100, maxVUs: 1000 }`

const k6Script = `
import http from 'k6/http'
export const options = {
  scenarios: { warmUp: ${scenario(warmUpMs, 0)}, measured: ${scenario(durationMs, warmUpMs)} },
  thresholds: { 'http_req_duration{scenario:measured}': ['max>=0'], 'http_req_failed{scenario:measured}': ['rate>=0'] },
  summaryTrendStats: ['med', 'p(99)'],
}
export default function () { http.get('http://api:3150' + __ENV.TARGET) }
export function handleSummary(data) {
  const duration = data.metrics['http_req_duration{scenario:measured}'].values
  return { stdout: JSON.stringify({ med: duration.med, failed: data.metrics['http_req_failed{scenario:measured}'].values.passes }) }
}
`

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
    return parseRun(output)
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
  const k6: unknown = JSON.parse(docker([...lab, 'run', '--rm', '-T', '-e', `TARGET=${path}`, 'k6', 'run', '--quiet', '-'], k6Script))
  const ours = parseRun(docker(probe(path)))
  const k6Median = numberIn(k6, 'med')
  const medianGap = Math.abs(ours.medianMs - k6Median) / k6Median

  const stall = await stalledRun()
  const caught = stall.records.filter(([scheduledAt, endedAt]) => endedAt - scheduledAt > 200)
  const finishes = caught.map(([, endedAt]) => endedAt)
  const latencies = caught.map(([scheduledAt, endedAt]) => endedAt - scheduledAt)

  const constantRatePasses = medianGap <= 0.1 && ours.failures === 0 && numberIn(k6, 'failed') === 0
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
          k6Failures: numberIn(k6, 'failed'),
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
