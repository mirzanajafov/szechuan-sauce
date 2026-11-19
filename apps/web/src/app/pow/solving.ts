import type { SolveRequest, SolveResult } from './solver.ts'

export function aSolver(): Worker {
  return new Worker(new URL('./solver.ts', import.meta.url), { type: 'module' })
}

export function solvedIn(worker: Worker, request: SolveRequest): Promise<SolveResult> {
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
