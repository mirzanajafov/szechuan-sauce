import { numberIn } from './json.ts'

export interface K6Run {
  medianMs: number
  p99Ms: number
  failed: number
  dropped: number
}

const scenario = (rate: number, durationMs: number, startTimeMs: number) =>
  `{ executor: 'constant-arrival-rate', rate: ${String(rate)}, timeUnit: '1s', duration: '${String(durationMs)}ms', startTime: '${String(startTimeMs)}ms', preAllocatedVUs: 100, maxVUs: 1000 }`

export function constantRateScript(rate: number, warmUpMs: number, durationMs: number): string {
  return `
import http from 'k6/http'
export const options = {
  scenarios: { warmUp: ${scenario(rate, warmUpMs, 0)}, measured: ${scenario(rate, durationMs, warmUpMs)} },
  thresholds: { 'http_req_duration{scenario:measured}': ['max>=0'], 'http_req_failed{scenario:measured}': ['rate>=0'], 'dropped_iterations{scenario:measured}': ['count>=0'] },
  summaryTrendStats: ['med', 'p(99)'],
}
export default function () { http.get(__ENV.URL) }
export function handleSummary(data) {
  const duration = data.metrics['http_req_duration{scenario:measured}'].values
  return { stdout: JSON.stringify({ med: duration.med, p99: duration['p(99)'], failed: data.metrics['http_req_failed{scenario:measured}'].values.passes, dropped: data.metrics['dropped_iterations{scenario:measured}'] ? data.metrics['dropped_iterations{scenario:measured}'].values.count : 0 }) }
}
`
}

export function parseK6Run(output: string): K6Run {
  const parsed: unknown = JSON.parse(output)
  return { medianMs: numberIn(parsed, 'med'), p99Ms: numberIn(parsed, 'p99'), failed: numberIn(parsed, 'failed'), dropped: numberIn(parsed, 'dropped') }
}
