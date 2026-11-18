import { subPuzzles } from '@szechuan/pow'

const longestToken = 2048
const largestCounter = 2 ** 32 - 1
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const idempotencyKey = /^[\x21-\x7e]{8,64}$/

function refused(what: string): Error {
  return new Error(`the page sent a ${what} the server does not take`)
}

export function idOf(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw refused(what)
  return value
}

export function tokenOf(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > longestToken) throw refused(what)
  return value
}

export function solutionOf(value: unknown): number[] {
  if (!Array.isArray(value) || value.length !== subPuzzles) throw refused('solution')
  return value.map((counter: unknown) => {
    if (typeof counter !== 'number' || !Number.isInteger(counter) || counter < 0 || counter > largestCounter) throw refused('solution')
    return counter
  })
}

export function reservationIdOf(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw refused('reservation id')
  return value
}

export function idempotencyKeyOf(value: unknown): string {
  if (typeof value !== 'string' || !idempotencyKey.test(value)) throw refused('idempotency key')
  return value
}

export function requestIdOf(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,14}$/.test(value)) throw refused('purchase request id')
  return Number(value)
}
