'use client'

import { subPuzzles } from '@szechuan/pow'
import { useEffect, useId, useRef, useState } from 'react'
import { type RunStatus, samplesText } from './samples.ts'
import type { SolveResult } from './solver.ts'
import { aSolver, solvedIn } from './solving.ts'

const realPercentileFrom = 100

type BenchState = { name: 'idle' } | RunStatus

function randomChallenge(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `pow-page.${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] ?? 0
}

interface HighEntropyValues {
  model?: string
  platformVersion?: string
}

interface HighEntropyNavigator {
  userAgentData: { getHighEntropyValues(hints: string[]): Promise<HighEntropyValues> }
}

const hasUserAgentData = (value: Navigator): value is Navigator & HighEntropyNavigator =>
  'userAgentData' in value && typeof value.userAgentData === 'object' && value.userAgentData !== null && 'getHighEntropyValues' in value.userAgentData

async function deviceOf(): Promise<string> {
  const cores = `${String(navigator.hardwareConcurrency)} cores`
  if (!hasUserAgentData(navigator)) return `${navigator.userAgent}, ${cores}`
  const { model, platformVersion } = await navigator.userAgentData
    .getHighEntropyValues(['model', 'platformVersion'])
    .catch((): HighEntropyValues => ({}))
  return [model, platformVersion && `platform ${platformVersion}`, cores, navigator.userAgent].filter(Boolean).join(', ')
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`

function Samples({ text }: { text: string }) {
  const block = useRef<HTMLPreElement>(null)
  const helpId = useId()
  const [copied, setCopied] = useState<string | null>(null)

  function selectAll() {
    const selection = window.getSelection()
    if (!block.current || !selection) return
    const range = document.createRange()
    range.selectNodeContents(block.current)
    selection.removeAllRanges()
    selection.addRange(range)
  }

  function copy() {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(text)
    }, selectAll)
  }

  return (
    <>
      <pre ref={block} className="samples" tabIndex={0} aria-label="The run as text" aria-describedby={helpId}>
        {text}
      </pre>
      <div className="actions">
        <button type="button" className="quiet" onClick={selectAll}>
          Select all
        </button>
        {window.isSecureContext && (
          <button type="button" className="quiet" onClick={copy}>
            {copied === text ? 'Copied' : 'Copy'}
          </button>
        )}
      </div>
      <p id={helpId} className="muted">
        The device and the run come first, then CSV from ms,hashes on, one solve a line.
      </p>
    </>
  )
}

export function Bench({ difficulty, count }: { difficulty: number; count: number }) {
  const [results, setResults] = useState<SolveResult[]>([])
  const [state, setState] = useState<BenchState>({ name: 'idle' })
  const [device, setDevice] = useState('')
  const worker = useRef<Worker | null>(null)

  useEffect(() => {
    void deviceOf().then(setDevice)
    return () => worker.current?.terminate()
  }, [])

  async function run() {
    setState({ name: 'running' })
    setResults([])
    const solver = aSolver()
    worker.current = solver
    try {
      for (let index = 0; index < count; index += 1) {
        const result = await solvedIn(solver, { challenge: randomChallenge(), difficulty })
        setResults((done) => [...done, result])
      }
      setState({ name: 'complete' })
    } catch (error) {
      setState({ name: 'failed', reason: String(error) })
    } finally {
      solver.terminate()
      worker.current = null
    }
  }

  const running = state.name === 'running'
  const times = results.map(({ ms }) => ms).sort((a, b) => a - b)
  const totalMs = results.reduce((sum, { ms }) => sum + ms, 0)
  const totalHashes = results.reduce((sum, { hashes }) => sum + hashes, 0)

  return (
    <>
      <button type="button" disabled={running} onClick={() => void run()}>
        {running ? `Solving ${String(results.length + 1)} of ${String(count)}` : `Solve ${String(count)} challenges`}
      </button>
      {state.name === 'failed' && <p>The solver failed: {state.reason}</p>}
      {state.name !== 'idle' && results.length > 0 && (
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
          <Samples text={samplesText({ device, difficulty, asked: count, status: state, results })} />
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
