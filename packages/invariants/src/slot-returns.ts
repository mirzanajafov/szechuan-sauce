import { longestPurchaseMs, type Violation } from './model.ts'
import type { SlotChange } from './replay.ts'
import { slotSampleEveryMs } from './slot-samples.ts'

export interface SlotSample {
  at: number
  free: ReadonlySet<number>
  pending: ReadonlyMap<number, number>
}

export interface SlotSampling {
  from: number
  to: number
  samples: readonly SlotSample[]
}

export interface SlotReturns {
  violations: Violation[]
  longestOutMs: number
  longestGapMs: number
}

export const anyRunBoundMs = 12_000

const longestSampleGapMs = 2 * slotSampleEveryMs

export function sparseSlotSamples(longestGapMs: number | null): string | undefined {
  if (longestGapMs === null || longestGapMs <= longestSampleGapMs) return undefined
  return `the slot sampler went ${String(longestGapMs)} ms without a sample, and the release bound needs one every ${String(longestSampleGapMs)} ms`
}

type OutKind = 'release' | 'pop' | 'unexplained'

interface OutInterval {
  kind: OutKind
  startedAt: number
  samplesOut: number
}

interface SlotTrack {
  changes: { at: number; live: boolean }[]
  next: number
  live: boolean
  releasedAt: number | null
  out: OutInterval | undefined
}

export function longestGap(times: readonly number[], from: number, to: number): number {
  const bounds = [from, ...times.filter((time) => time > from && time < to), to]
  return Math.max(...bounds.slice(1).map((time, index) => time - (bounds[index] ?? time)))
}

export function checkSlotReturns(stock: number, { from, to, samples }: SlotSampling, changes: readonly SlotChange[], faults: boolean): SlotReturns {
  const tracks = new Map<number, SlotTrack>()
  for (let slot = 1; slot <= stock; slot += 1) tracks.set(slot, { changes: [], next: 0, live: false, releasedAt: null, out: undefined })
  for (const change of [...changes].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    tracks.get(change.slot)?.changes.push({ at: change.at.getTime(), live: change.live })
  }

  const violations: Violation[] = []
  let longestOutMs = 0
  const close = (slot: number, out: OutInterval, endedAt: number) => {
    const duration = endedAt - out.startedAt
    longestOutMs = Math.max(longestOutMs, duration)
    const problem = boundBroken(out, duration, faults)
    if (problem) violations.push({ invariant: 'I2', message: `slot ${String(slot)} ${problem}` })
  }

  for (const sample of [...samples].sort((a, b) => a.at - b.at)) {
    for (const [slot, track] of tracks) {
      for (const change of changesUntil(track, sample.at)) {
        if (change.live && track.out) {
          if (track.out.kind !== 'pop') close(slot, track.out, change.at)
          track.out = undefined
        }
        track.live = change.live
        if (!change.live) track.releasedAt = change.at
      }
      if (track.live) continue
      if (sample.free.has(slot)) {
        if (track.out) close(slot, track.out, sample.at)
        track.out = undefined
        track.releasedAt = null
        continue
      }
      const claimedAt = sample.pending.get(slot)
      if (track.out && claimedAt !== undefined && claimedAt > track.out.startedAt) {
        close(slot, track.out, claimedAt)
        track.out = undefined
      }
      track.out ??= startOut(track, claimedAt, sample.at)
      track.out.samplesOut += 1
    }
  }

  const last = samples.reduce((latest, sample) => Math.max(latest, sample.at), -Infinity)
  for (const [slot, track] of tracks) if (track.out) close(slot, track.out, last)
  const longestGapMs = longestGap(
    samples.map((sample) => sample.at),
    from,
    to,
  )
  return { violations, longestOutMs, longestGapMs }
}

function* changesUntil(track: SlotTrack, until: number): Generator<{ at: number; live: boolean }> {
  for (let change = track.changes[track.next]; change && change.at <= until; change = track.changes[track.next]) {
    track.next += 1
    yield change
  }
}

function startOut(track: SlotTrack, claimedAt: number | undefined, seenAt: number): OutInterval {
  if (claimedAt !== undefined && (track.releasedAt === null || claimedAt > track.releasedAt)) return { kind: 'pop', startedAt: claimedAt, samplesOut: 0 }
  if (track.releasedAt !== null) return { kind: 'release', startedAt: track.releasedAt, samplesOut: 0 }
  return { kind: 'unexplained', startedAt: seenAt, samplesOut: 0 }
}

function boundBroken(out: OutInterval, duration: number, faults: boolean): string | undefined {
  const seconds = (duration / 1000).toFixed(1)
  if (duration > anyRunBoundMs) return `was out of the set for ${seconds} s, longer than the reconciler's bound`
  if (faults) return undefined
  if (out.kind === 'release' && out.samplesOut > 1) return `was still out of the set two samples after its release`
  if (out.kind === 'pop' && duration > longestPurchaseMs) return `was popped and not given back for ${seconds} s, longer than a purchase may take`
  if (out.kind === 'unexplained') return `left the set with no release and no claim in a run without faults`
  return undefined
}
