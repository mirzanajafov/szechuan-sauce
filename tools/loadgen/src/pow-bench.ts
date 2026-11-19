import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { fields } from '@szechuan/contracts'
import { defaultDifficulty, preimageBytes, solve, subPuzzles } from '@szechuan/pow'
import { positive } from './arguments.ts'

const usage = 'usage: pow-bench.ts solve <challenges> | solutions <challenges> | hash <seconds> <workers>'
const hashesPerTimeCheck = 1000

interface Hashing {
  hashes: number
  startedAt: number
  endedAt: number
}

const challengeOf = (index: number) => `e5-${String(index)}`
const now = () => performance.timeOrigin + performance.now()

function solves(challenges: number) {
  return Array.from({ length: challenges }, (_, index) => {
    const startedAt = performance.now()
    const { hashes } = solve(challengeOf(index), defaultDifficulty)
    return { hashes, ms: performance.now() - startedAt }
  })
}

function solutions(challenges: number) {
  return Array.from({ length: challenges }, (_, index) => ({
    challenge: challengeOf(index),
    difficulty: defaultDifficulty,
    solution: solve(challengeOf(index), defaultDifficulty).solution,
  }))
}

function hashFor(seconds: number): Hashing {
  const preimage = new Uint8Array(preimageBytes)
  const startedAt = now()
  const until = startedAt + seconds * 1000
  let hashes = 0
  while (now() < until) {
    for (let index = 0; index < hashesPerTimeCheck; index += 1) createHash('sha256').update(preimage).digest()
    hashes += hashesPerTimeCheck
  }
  return { hashes, startedAt, endedAt: now() }
}

function nextMessage(worker: Worker): Promise<unknown> {
  return new Promise((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
  })
}

function hashingOf(message: unknown): Hashing {
  const { hashes, startedAt, endedAt } = fields(message) ?? {}
  if (typeof hashes !== 'number' || typeof startedAt !== 'number' || typeof endedAt !== 'number') throw new Error('a hashing worker sent no result')
  return { hashes, startedAt, endedAt }
}

async function hashOnWorkers(seconds: number, count: number): Promise<Hashing[]> {
  const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const workers = Array.from({ length: count }, () => new Worker(new URL(import.meta.url), { workerData: { seconds, barrier } }))
  await Promise.all(workers.map(nextMessage))
  Atomics.store(barrier, 0, 1)
  Atomics.notify(barrier, 0)
  return (await Promise.all(workers.map(nextMessage))).map(hashingOf)
}

function hashAfterTheBarrier(): void {
  const { seconds, barrier } = fields(workerData) ?? {}
  if (typeof seconds !== 'number' || !(barrier instanceof Int32Array)) throw new Error('a hashing worker started without its seconds and barrier')
  parentPort?.postMessage('ready')
  Atomics.wait(barrier, 0, 0)
  parentPort?.postMessage(hashFor(seconds))
}

async function bench(): Promise<void> {
  const [mode, size, workers, ...rest] = process.argv.slice(2)
  const work = { difficulty: defaultDifficulty, subPuzzles, preimageBytes }
  if (mode === 'solve' && workers === undefined) console.log(JSON.stringify({ mode, ...work, solves: solves(positive(size, usage)) }))
  else if (mode === 'solutions' && workers === undefined) console.log(JSON.stringify({ mode, ...work, solved: solutions(positive(size, usage)) }))
  else if (mode === 'hash' && rest.length === 0)
    console.log(JSON.stringify({ mode, ...work, workers: await hashOnWorkers(positive(size, usage), positive(workers, usage)) }))
  else throw new Error(usage)
}

if (isMainThread) await bench()
else hashAfterTheBarrier()
