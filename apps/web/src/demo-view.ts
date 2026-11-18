import { currentOf, type DemoCurrent } from '@szechuan/contracts'

export type DemoView = { state: 'unavailable' } | { state: 'none' } | { state: 'drop'; current: DemoCurrent }

export function viewOf(value: unknown): DemoView | undefined {
  if (typeof value !== 'object' || value === null || !('state' in value)) return undefined
  const { state } = value
  if (state === 'unavailable' || state === 'none') return { state }
  const current = state === 'drop' && 'current' in value ? currentOf(value.current) : undefined
  return current && { state: 'drop', current }
}
