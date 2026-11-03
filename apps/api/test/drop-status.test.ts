import { describe, expect, it } from 'vitest'
import { type LifecycleFacts, nextStatus } from '../src/drops/drop-status.ts'

const start = new Date('2026-10-28T12:00:00Z')
const at = (seconds: number) => new Date(start.getTime() + seconds * 1000)

function facts(overrides: Partial<LifecycleFacts>): LifecycleFacts {
  return {
    status: 'selling',
    approach: 'update',
    room: false,
    opensAt: at(-60),
    startsAt: start,
    endsAt: at(120),
    endedAt: null,
    now: at(1),
    hasAvailable: true,
    hasLiveHolds: false,
    hasPendingRequests: false,
    ...overrides,
  }
}

describe('a drop moving along', () => {
  it.each<[string, Partial<LifecycleFacts>, LifecycleFacts['status']]>([
    ['waits for its start', { status: 'scheduled', now: at(-30) }, 'scheduled'],
    ['opens the room before the start', { status: 'scheduled', room: true, now: at(-30) }, 'open'],
    ['sells from the start', { status: 'scheduled', now: start }, 'selling'],
    ['sells from the start out of the room', { status: 'open', room: true, now: start }, 'selling'],
    ['is sold out while live holds may give units back', { hasAvailable: false, hasLiveHolds: true }, 'sold_out'],
    ['sells again when a unit comes back', { status: 'sold_out', hasAvailable: true, hasLiveHolds: true }, 'selling'],
    ['ends when nothing is available and no hold is live', { status: 'sold_out', hasAvailable: false }, 'ended'],
    ['ends at its hard end with stock left', { now: at(120) }, 'ended'],
    ['stays ended while holds are live', { status: 'ended', now: at(130), hasLiveHolds: true }, 'ended'],
    ['settles once no hold is live and no purchase can still be in flight', { status: 'ended', endedAt: at(120), now: at(127) }, 'settled'],
    ['waits for purchases still in flight past the end before settling', { status: 'ended', endedAt: at(120), now: at(126) }, 'ended'],
    ['settles a drop that sold out early soon after it ended, not at its hard end', { status: 'ended', endedAt: at(30), now: at(37) }, 'settled'],
    ['leaves settling a redis drop to the reconciler', { status: 'ended', approach: 'redis', now: at(130) }, 'ended'],
    [
      'waits for the queue to decide every request before settling',
      { status: 'ended', approach: 'queue', endedAt: at(120), now: at(130), hasPendingRequests: true },
      'ended',
    ],
    ['stays settled', { status: 'settled', now: at(130), hasLiveHolds: true }, 'settled'],
  ])('%s', (_, overrides, expected) => {
    expect(nextStatus(facts(overrides))).toBe(expected)
  })
})
