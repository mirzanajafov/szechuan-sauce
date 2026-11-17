'use client'

import { useState, useSyncExternalStore } from 'react'
import type { SolveRequest, SolveResult } from './solver.ts'

const challenges = 20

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
      reject(new Error(event.message))
    }
    worker.postMessage(request)
  })
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`
const unchanging = () => () => undefined

export function Bench({ difficulty }: { difficulty: number }) {
  const [results, setResults] = useState<SolveResult[]>([])
  const [running, setRunning] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const device = useSyncExternalStore(
    unchanging,
    () => navigator.userAgent,
    () => '',
  )

  async function run() {
    setRunning(true)
    setResults([])
    setFailure(null)
    const worker = new Worker(new URL('./solver.ts', import.meta.url), { type: 'module' })
    try {
      for (let index = 0; index < challenges; index += 1) {
        const result = await solvedIn(worker, { challenge: randomChallenge(), difficulty })
        setResults((done) => [...done, result])
      }
    } catch (error) {
      setFailure(String(error))
    } finally {
      worker.terminate()
      setRunning(false)
    }
  }

  const times = results.map(({ ms }) => ms).sort((a, b) => a - b)
  const totalMs = results.reduce((sum, { ms }) => sum + ms, 0)
  const totalHashes = results.reduce((sum, { hashes }) => sum + hashes, 0)

  return (
    <>
      <button type="button" disabled={running} onClick={() => void run()}>
        {running ? `Solving ${String(results.length + 1)} of ${String(challenges)}` : `Solve ${String(challenges)} challenges`}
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
              <dt>99th percentile</dt>
              <dd>{seconds(percentile(times, 0.99))}</dd>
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
        {difficulty} bits, {challenges} challenges of 8 sub-puzzles each. {device}
      </p>
    </>
  )
}
