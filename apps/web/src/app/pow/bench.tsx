'use client'

import { subPuzzles } from '@szechuan/pow'
import { useEffect, useRef, useState } from 'react'
import type { SolveRequest, SolveResult } from './solver.ts'

const realPercentileFrom = 100

function randomChallenge(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `pow-page.${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] ?? 0
}

function solvedIn(worker: Worker, request: SolveRequest): Promise<SolveResult> {
  return new Promise((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<SolveResult>) => {
      resolve(event.data)
    }
    worker.onerror = (event) => {
      reject(new Error(event.message || 'the solver could not start'))
    }
    worker.onmessageerror = () => {
      reject(new Error('the solver sent a message that could not be read'))
    }
    worker.postMessage(request)
  })
}

interface HighEntropyNavigator {
  userAgentData: { getHighEntropyValues(hints: string[]): Promise<{ model?: string; platformVersion?: string }> }
}

const hasUserAgentData = (value: Navigator): value is Navigator & HighEntropyNavigator =>
  'userAgentData' in value && typeof value.userAgentData === 'object' && value.userAgentData !== null && 'getHighEntropyValues' in value.userAgentData

async function deviceOf(): Promise<string> {
  const cores = `${String(navigator.hardwareConcurrency)} cores`
  if (!hasUserAgentData(navigator)) return `${navigator.userAgent}, ${cores}`
  const { model, platformVersion } = await navigator.userAgentData.getHighEntropyValues(['model', 'platformVersion'])
  return [model, platformVersion && `platform ${platformVersion}`, cores, navigator.userAgent].filter(Boolean).join(', ')
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`

export function Bench({ difficulty, count }: { difficulty: number; count: number }) {
  const [results, setResults] = useState<SolveResult[]>([])
  const [running, setRunning] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [device, setDevice] = useState('')
  const worker = useRef<Worker | null>(null)

  useEffect(() => {
    void deviceOf().then(setDevice)
    return () => worker.current?.terminate()
  }, [])

  async function run() {
    setRunning(true)
    setResults([])
    setFailure(null)
    const solver = new Worker(new URL('./solver.ts', import.meta.url), { type: 'module' })
    worker.current = solver
    try {
      for (let index = 0; index < count; index += 1) {
        const result = await solvedIn(solver, { challenge: randomChallenge(), difficulty })
        setResults((done) => [...done, result])
      }
    } catch (error) {
      setFailure(String(error))
    } finally {
      solver.terminate()
      worker.current = null
      setRunning(false)
    }
  }

  const times = results.map(({ ms }) => ms).sort((a, b) => a - b)
  const totalMs = results.reduce((sum, { ms }) => sum + ms, 0)
  const totalHashes = results.reduce((sum, { hashes }) => sum + hashes, 0)

  return (
    <>
      <button type="button" disabled={running} onClick={() => void run()}>
        {running ? `Solving ${String(results.length + 1)} of ${String(count)}` : `Solve ${String(count)} challenges`}
      </button>
      {failure && <p>The solver failed: {failure}</p>}
      {results.length > 0 && (
        <>
          <dl>
            <div>
              <dt>median</dt>
              <dd>{seconds(percentile(times, 0.5))}</dd>
            </div>
            <div>
              <dt>{results.length >= realPercentileFrom ? '99th percentile' : `slowest of ${String(results.length)}`}</dt>
              <dd>{seconds(results.length >= realPercentileFrom ? percentile(times, 0.99) : (times.at(-1) ?? 0))}</dd>
            </div>
            <div>
              <dt>hashes a second</dt>
              <dd>{totalMs > 0 ? Math.round((totalHashes / totalMs) * 1000).toLocaleString('en') : '-'}</dd>
            </div>
          </dl>
          <table>
            <thead>
              <tr>
                <th>challenge</th>
                <th>time</th>
                <th>hashes</th>
              </tr>
            </thead>
            <tbody>
              {results.map(({ ms, hashes }, index) => (
                <tr key={index}>
                  <td>{index + 1}</td>
                  <td>{seconds(ms)}</td>
                  <td>{hashes.toLocaleString('en')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <p className="muted">
        {difficulty} bits, {count} challenges of {subPuzzles} sub-puzzles each. {device}
      </p>
    </>
  )
}
