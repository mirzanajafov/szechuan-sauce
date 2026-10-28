import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../../..', import.meta.url))

const path = `/${process.argv[2] ?? 'health'}`
const rate = 300
const warmUpMs = 2000
const durationMs = 20_000
const lab = ['compose', '-f', 'docker-compose.yml', '-f', 'tools/lab/compose.yml', '--profile', 'lab']
const probe = (target: string) => [...lab, 'run', '--rm', '-T', 'loadgen', 'node', 'src/rate.ts', 'http://api:3150', target, String(rate), String(durationMs)]

interface RateRun {
  medianMs: number
  scheduleLagP99Ms: number
  records: [number, number][]
}

function docker(args: string[], input?: string): string {
  const result = spawnSync('docker', args, { cwd: repo, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`docker ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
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
    medianMs: numberIn(parsed, 'latency', 'p50'),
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
  thresholds: { 'http_req_duration{scenario:measured}': ['max>=0'] },
  summaryTrendStats: ['med', 'p(99)'],
}
export default function () { http.get('http://api:3150${path}') }
export function handleSummary(data) { return { stdout: JSON.stringify(data.metrics['http_req_duration{scenario:measured}'].values) } }
`

async function stalledRun(): Promise<RateRun> {
  const stalled = spawn('docker', probe('/health'), { cwd: repo })
  let output = ''
  let errors = ''
  stalled.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
  const recording = new Promise<void>((resolve) => {
    stalled.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.toString()
      if (errors.includes('recording\n')) resolve()
    })
  })
  const exited = new Promise<number | null>((resolve) => stalled.on('close', resolve))
  await Promise.race([recording, exited])
  await sleep(4000)
  docker([...lab, 'pause', 'api'])
  await sleep(1000)
  docker([...lab, 'unpause', 'api'])
  const status = await exited
  if (status !== 0) throw new Error(`the stalled run failed with ${String(status)}: ${errors}`)
  return parseRun(output)
}

docker([...lab, 'up', '-d', '--build', '--wait', 'api'])
docker([...lab, 'build', 'loadgen'])

const k6: unknown = JSON.parse(docker([...lab, 'run', '--rm', '-T', 'k6', 'run', '--quiet', '-'], k6Script))
const ours = parseRun(docker(probe(path)))
const k6Median = numberIn(k6, 'med')
const medianGap = Math.abs(ours.medianMs - k6Median) / k6Median

const stall = await stalledRun()
const caught = stall.records.filter(([scheduledAt, endedAt]) => endedAt - scheduledAt > 200)
const finishes = caught.map(([, endedAt]) => endedAt)
const latencies = caught.map(([scheduledAt, endedAt]) => endedAt - scheduledAt)

console.log(
  JSON.stringify(
    {
      constantRate: {
        path,
        rate,
        k6MedianMs: k6Median,
        oursMedianMs: ours.medianMs,
        gap: medianGap,
        passes: medianGap <= 0.1,
        ourScheduleLagP99Ms: ours.scheduleLagP99Ms,
      },
      plantedStall: {
        caught: caught.length,
        longestMs: Math.max(...latencies),
        shortestMs: Math.min(...latencies),
        finishSpreadMs: Math.max(...finishes) - Math.min(...finishes),
        passes: caught.length > rate * 0.7 && Math.max(...latencies) > 800 && Math.max(...finishes) - Math.min(...finishes) < 150,
      },
    },
    null,
    2,
  ),
)
