import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { defaultDifficulty, preimageBytes, solve, subPuzzles, verify } from '@szechuan/pow'
import { positive } from './arguments.ts'

const usage = 'usage: pow-bench.ts solve <challenges> | verify <rounds of 10 checks> | hash <seconds>'
const solutionsChecked = 10
const hashesPerTimeCheck = 1000

const challengeOf = (index: number) => `e5-${String(index)}`

function solves(challenges: number) {
  return Array.from({ length: challenges }, (_, index) => {
    const startedAt = performance.now()
    const { hashes } = solve(challengeOf(index), defaultDifficulty)
    return { hashes, ms: performance.now() - startedAt }
  })
}

function checks(rounds: number) {
  const solved = Array.from({ length: solutionsChecked }, (_, index) => ({
    challenge: challengeOf(index),
    solution: solve(challengeOf(index), defaultDifficulty).solution,
  }))
  const startedAt = performance.now()
  for (let round = 0; round < rounds; round += 1) {
    for (const { challenge, solution } of solved) {
      if (!verify(challenge, defaultDifficulty, solution)) throw new Error(`the solution of ${challenge} didn't verify`)
    }
  }
  return { checks: rounds * solved.length, ms: performance.now() - startedAt }
}

function hashes(seconds: number) {
  const preimage = new Uint8Array(preimageBytes)
  const startedAt = performance.now()
  const until = startedAt + seconds * 1000
  let done = 0
  while (performance.now() < until) {
    for (let index = 0; index < hashesPerTimeCheck; index += 1) createHash('sha256').update(preimage).digest()
    done += hashesPerTimeCheck
  }
  return { hashes: done, ms: performance.now() - startedAt }
}

const [mode, size, ...rest] = process.argv.slice(2)
if (rest.length > 0) throw new Error(usage)
const work = { difficulty: defaultDifficulty, subPuzzles, preimageBytes }
if (mode === 'solve') console.log(JSON.stringify({ mode, ...work, solves: solves(positive(size, usage)) }))
else if (mode === 'verify') console.log(JSON.stringify({ mode, ...work, ...checks(positive(size, usage)) }))
else if (mode === 'hash') console.log(JSON.stringify({ mode, ...work, ...hashes(positive(size, usage)) }))
else throw new Error(usage)
