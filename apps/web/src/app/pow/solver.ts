import { solve } from '@szechuan/pow'

export interface SolveRequest {
  challenge: string
  difficulty: number
}

export interface SolveResult {
  ms: number
  hashes: number
  solution: number[]
}

addEventListener('message', (event: MessageEvent<SolveRequest>) => {
  const startedAt = performance.now()
  const { hashes, solution } = solve(event.data.challenge, event.data.difficulty)
  const result: SolveResult = { ms: performance.now() - startedAt, hashes, solution }
  postMessage(result)
})
