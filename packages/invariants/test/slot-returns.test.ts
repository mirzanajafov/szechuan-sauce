import { describe, expect, it } from 'vitest'
import type { SlotChange } from '../src/replay.ts'
import { checkSlotReturns, type SlotSample } from '../src/slot-returns.ts'

const stock = 2
const t0 = Date.UTC(2026, 9, 28, 12)

function samples(seconds: number, state: (at: number) => { free: number[]; pending?: [number, number][] }): SlotSample[] {
  return Array.from({ length: seconds * 10 + 1 }, (_, index) => {
    const at = t0 + index * 100
    const { free, pending = [] } = state(at)
    return { at, free: new Set(free), pending: new Map(pending) }
  })
}

const change = (slot: number, seconds: number, live: boolean): SlotChange => ({ slot, at: new Date(t0 + seconds * 1000), live })

describe('slots coming back to the set', () => {
  it('passes a release whose slot is back by the next sample', () => {
    const returns = checkSlotReturns(
      stock,
      samples(3, (at) => ({ free: at < t0 + 1050 ? [2] : [1, 2] })),
      [change(1, 0, true), change(1, 1, false)],
      false,
    )

    expect(returns.violations).toEqual([])
  })

  it('catches a release whose slot is still out two samples later, the way a release without its SADD looks', () => {
    const returns = checkSlotReturns(
      stock,
      samples(3, (at) => ({ free: at < t0 + 1250 ? [2] : [1, 2] })),
      [change(1, 0, true), change(1, 1, false)],
      false,
    )

    expect(returns.violations.map((violation) => violation.message)).toEqual(['slot 1 was still out of the set two samples after its release'])
  })

  it('passes a pop that the API gave back after waiting 5 s for a connection, which two samples would have failed', () => {
    const popped = t0 + 500
    const returns = checkSlotReturns(
      stock,
      samples(7, (at) => (at >= popped && at < popped + 5000 ? { free: [2], pending: [[1, popped]] } : { free: [1, 2] })),
      [],
      false,
    )

    expect(returns.violations).toEqual([])
    expect(returns.longestOutMs).toBe(5000)
  })

  it('catches a pop that is not given back within the longest a purchase may take', () => {
    const popped = t0 + 500
    const returns = checkSlotReturns(
      stock,
      samples(10, (at) => (at >= popped && at < popped + 8000 ? { free: [2], pending: [[1, popped]] } : { free: [1, 2] })),
      [],
      false,
    )

    expect(returns.violations.map((violation) => violation.message)).toEqual([
      'slot 1 was popped and not given back for 8.0 s, longer than a purchase may take',
    ])
  })

  it('ignores a pop whose insert committed, however long the insert took', () => {
    const popped = t0 + 500
    const returns = checkSlotReturns(
      stock,
      samples(8, (at) => (at < popped ? { free: [1, 2] } : at < t0 + 6500 ? { free: [2], pending: [[1, popped]] } : { free: [2] })),
      [change(1, 6.5, true)],
      false,
    )

    expect(returns.violations).toEqual([])
  })

  it('catches a slot that leaves the set with no release and no claim, unless faults were injected', () => {
    const state = (at: number) => ({ free: at >= t0 + 1000 && at < t0 + 2000 ? [2] : [1, 2] })

    expect(checkSlotReturns(stock, samples(3, state), [], false).violations.map((violation) => violation.message)).toEqual([
      'slot 1 left the set with no release and no claim in a run without faults',
    ])
    expect(checkSlotReturns(stock, samples(3, state), [], true).violations).toEqual([])
  })

  it('treats a claim left pending from before a release as stale, not as a pop that started back then', () => {
    const popped = t0 + 100
    const returns = checkSlotReturns(
      stock,
      samples(3, (at) => (at < t0 + 1050 ? { free: [2], pending: [[1, popped]] } : { free: [1, 2] })),
      [change(1, 0.2, true), change(1, 1, false)],
      false,
    )

    expect(returns.violations).toEqual([])
  })

  it('holds a slot taken and released between two samples to the release bound, not to the pop it began with', () => {
    const popped = t0 + 450
    const returns = checkSlotReturns(
      stock,
      samples(3, (at) =>
        at < popped ? { free: [1, 2] } : at < t0 + 600 ? { free: [2], pending: [[1, popped]] } : at < t0 + 1500 ? { free: [2] } : { free: [1, 2] },
      ),
      [change(1, 0.52, true), change(1, 0.54, false)],
      false,
    )

    expect(returns.violations.map((violation) => violation.message)).toEqual(['slot 1 was still out of the set two samples after its release'])
  })

  it('times a slot popped again between two samples from the newer claim, not from the one that gave it back', () => {
    const returns = checkSlotReturns(
      stock,
      samples(9, (at) =>
        at < t0 + 500
          ? { free: [1, 2] }
          : at < t0 + 600
            ? { free: [2], pending: [[1, t0 + 450]] }
            : at < t0 + 7500
              ? { free: [2], pending: [[1, t0 + 580]] }
              : { free: [1, 2] },
      ),
      [],
      false,
    )

    expect(returns.violations).toEqual([])
    expect(returns.longestOutMs).toBe(6920)
  })

  it('ends a release interval when a newer claim shows the slot was back in the set, not at the sample that saw the claim', () => {
    const returns = checkSlotReturns(
      stock,
      samples(15, (at) => (at < t0 + 12_100 ? { free: [2] } : at < t0 + 12_400 ? { free: [2], pending: [[1, t0 + 12_020]] } : { free: [1, 2] })),
      [change(1, 0, true), change(1, 0.05, false)],
      true,
    )

    expect(returns.violations).toEqual([])
    expect(returns.longestOutMs).toBe(11_970)
  })

  it('holds every run, faults or not, to the reconciler bound', () => {
    const returns = checkSlotReturns(
      stock,
      samples(15, (at) => ({ free: at < t0 + 13_500 ? [2] : [1, 2] })),
      [change(1, 0, true), change(1, 0.5, false)],
      true,
    )

    expect(returns.violations.map((violation) => violation.message)).toEqual(["slot 1 was out of the set for 13.0 s, longer than the reconciler's bound"])
  })
})
