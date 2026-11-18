import type { DemoCurrent, DemoDrop } from '@szechuan/contracts'
import type { DemoView } from '../src/demo-view.ts'

export function aDrop(overrides: Partial<DemoDrop> = {}): DemoDrop {
  return {
    id: 1_000_001,
    approach: 'update',
    room: false,
    stock: 1000,
    status: 'selling',
    startsAt: '2026-11-19T10:00:15.000Z',
    endsAt: '2026-11-19T10:02:15.000Z',
    ...overrides,
  }
}

export function aCurrent(overrides: Partial<DemoCurrent> = {}): DemoCurrent {
  const drop = overrides.drop ?? aDrop()
  return {
    drop,
    live: { dropId: drop.id, status: drop.status, sellable: 640, held: 250, confirmed: 110, oversold: 0, line: null },
    verdict: { state: 'pending' },
    ...overrides,
  }
}

export function aDropView(overrides: Partial<DemoCurrent> = {}): DemoView {
  return { state: 'drop', current: aCurrent(overrides) }
}
