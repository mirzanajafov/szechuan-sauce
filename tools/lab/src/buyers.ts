import { createHash } from 'node:crypto'

export const humans = 200_000
export const bots = 10_000

export interface LabBuyer {
  accountId: string
  sessionId: string
}

export function labBuyer(index: number): LabBuyer {
  return { accountId: uuidFrom(`account:${String(index)}`), sessionId: uuidFrom(`session:${String(index)}`) }
}

function uuidFrom(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}
