import { solve } from '@szechuan/pow'

export interface SolveRequest {
  challenge: string
  difficulty: number
}

export interface SolveResult {
  ms: number
  hashes: number
}

addEventListener('message', (event: MessageEvent<SolveRequest>) => {
  const startedAt = performance.now()
  const { hashes } = solve(event.data.challenge, event.data.difficulty)
  const result: SolveResult = { ms: performance.now() - startedAt, hashes }
  postMessage(result)
})
