import { longestGap } from './gaps.ts'
import { type ClockCause, type ClockInversion, type ClockOverrun, longestPurchaseMs, millisecondStampUs, type Violation } from './model.ts'
import type { SlotChange } from './replay.ts'
import { type SlotSampling, sparseSlotSamples } from './slot-samples.ts'

export interface SlotReturns {
  violations: Violation[]
  longestOutMs: number
  longestGapMs: number
  sparse: string | null
}

export const anyRunBoundMs = 12_000

type OutKind = 'release' | 'pop' | 'unexplained'

interface OutInterval {
  kind: OutKind
  startedAt: number
  firstSeenAt: number
  lastSeenAt: number
  samplesOut: number
  olderClaim?: { claimedAt: number; earlierAt: number }
}

interface SlotTrack {
  changes: { at: number; live: boolean }[]
  next: number
  live: boolean
  releasedAt: number | null
  out: OutInterval | undefined
}

export function checkSlotReturns(stock: number, { from, to, samples }: SlotSampling, changes: readonly SlotChange[], faults: boolean): SlotReturns {
  const tracks = new Map<number, SlotTrack>()
  for (let slot = 1; slot <= stock; slot += 1) tracks.set(slot, { changes: [], next: 0, live: false, releasedAt: null, out: undefined })
  for (const change of changes) {
    tracks.get(change.slot)?.changes.push({ at: change.at.getTime(), live: change.live })
  }

  const violations: Violation[] = []
  let longestOutMs = 0
  const close = (slot: number, out: OutInterval, endedAt: number, inserted = false) => {
    longestOutMs = Math.max(longestOutMs, endedAt - out.startedAt)
    const broken = boundBroken(out, endedAt, inserted, faults)
    if (broken)
      violations.push({
        invariant: 'I2',
        message: `slot ${String(slot)} ${broken.message}`,
        ...(broken.clockCauses.length > 0 && { clockCauses: broken.clockCauses }),
      })
  }

  const ordered = [...samples].sort((a, b) => a.at - b.at)
  for (const sample of ordered) {
    for (const [slot, track] of tracks) {
      for (const change of changesUntil(track, sample.at)) {
        if (change.live && track.out) {
          if (track.out.kind !== 'pop') close(slot, track.out, change.at, true)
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
      if (track.out.kind === 'release' && track.out.samplesOut < 2 && claimedAt !== undefined) {
        track.out.olderClaim ??= { claimedAt, earlierAt: track.out.samplesOut === 0 ? track.out.startedAt : track.out.firstSeenAt }
      }
      track.out.samplesOut += 1
      track.out.lastSeenAt = sample.at
    }
  }

  const times = ordered.map((sample) => sample.at)
  const last = times.at(-1) ?? -Infinity
  for (const [slot, track] of tracks) if (track.out) close(slot, track.out, last)
  const longestGapMs = longestGap(times, from, to)
  return { violations, longestOutMs, longestGapMs, sparse: faults ? null : sparseSlotSamples(longestGapMs) }
}

const seenBy = (change: { at: number; live: boolean }, sampledAt: number) => change.at < sampledAt || (change.at === sampledAt && change.live)

function* changesUntil(track: SlotTrack, until: number): Generator<{ at: number; live: boolean }> {
  for (let change = track.changes[track.next]; change && seenBy(change, until); change = track.changes[track.next]) {
    track.next += 1
    yield change
  }
}

function startOut(track: SlotTrack, claimedAt: number | undefined, seenAt: number): OutInterval {
  if (claimedAt !== undefined && (track.releasedAt === null || claimedAt >= track.releasedAt)) {
    return { kind: 'pop', startedAt: claimedAt, firstSeenAt: seenAt, lastSeenAt: seenAt, samplesOut: 0 }
  }
  if (track.releasedAt !== null) return { kind: 'release', startedAt: track.releasedAt, firstSeenAt: seenAt, lastSeenAt: seenAt, samplesOut: 0 }
  return { kind: 'unexplained', startedAt: seenAt, firstSeenAt: seenAt, lastSeenAt: seenAt, samplesOut: 0 }
}

interface BrokenBound {
  message: string
  clockCauses: ClockCause[]
}

function boundBroken(out: OutInterval, endedAt: number, inserted: boolean, faults: boolean): BrokenBound | undefined {
  const duration = endedAt - out.startedAt
  const seconds = (duration / 1000).toFixed(1)
  if (duration > anyRunBoundMs) {
    return { message: `was out of the set for ${seconds} s, longer than the reconciler's bound`, clockCauses: [overrun(endedAt, duration, anyRunBoundMs)] }
  }
  if (faults) return undefined
  if (out.kind === 'release' && out.samplesOut > 1) {
    return { message: `was still out of the set two samples after its release`, clockCauses: releaseCauses(out, endedAt, inserted) }
  }
  if (out.kind === 'pop' && duration > longestPurchaseMs) {
    return {
      message: `was popped and not given back for ${seconds} s, longer than a purchase may take`,
      clockCauses: [overrun(endedAt, duration, longestPurchaseMs)],
    }
  }
  if (out.kind === 'unexplained') {
    return { message: `left the set with no release and no claim in a run without faults`, clockCauses: inserted ? [inversion(out.startedAt, endedAt)] : [] }
  }
  return undefined
}

function releaseCauses({ startedAt, firstSeenAt, lastSeenAt, samplesOut, olderClaim }: OutInterval, endedAt: number, inserted: boolean): ClockInversion[] {
  const twoSamples = samplesOut === 2
  return [
    ...(olderClaim ? [inversion(olderClaim.claimedAt, olderClaim.earlierAt)] : []),
    ...(twoSamples ? [inversion(startedAt, firstSeenAt)] : []),
    ...(twoSamples && inserted ? [inversion(lastSeenAt, endedAt)] : []),
  ]
}

function inversion(laterReadingAt: number, earlierReadingAt: number): ClockInversion {
  return { kind: 'inversion', atMicros: laterReadingAt * 1000, byMicros: (laterReadingAt - earlierReadingAt) * 1000, resolutionUs: millisecondStampUs }
}

function overrun(endedAt: number, duration: number, boundMs: number): ClockOverrun {
  return { kind: 'overrun', atMicros: endedAt * 1000, byMicros: (duration - boundMs) * 1000, withinMs: boundMs, resolutionUs: millisecondStampUs }
}
