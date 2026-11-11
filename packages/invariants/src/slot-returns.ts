import { longestGap } from './gaps.ts'
import { type ClockCause, type ClockInversion, inversion, longestPurchaseMs, millisecondStampUs, overrun, type Violation } from './model.ts'
import type { SlotChange } from './replay.ts'
import { anyRunBoundMs, type Outage, type SlotSample, type SlotSampling, slotSampleEveryMs, sparseSlotSamples } from './slot-samples.ts'

export interface Recovery {
  answerSentAt: number
  heldInSet: number
  missing: number
  matchedAfterMs: number | null
  committedInLostWindow: number | null
}

export interface SlotReturns {
  violations: Violation[]
  longestOutMs: number
  longestGapMs: number
  sparse: string | null
  recoveries: Recovery[]
}

type OutKind = 'release' | 'pop' | 'unexplained'

interface OutInterval {
  kind: OutKind
  startedAt: number
  firstSeenAt: number
  lastSeenAt: number
  samplesOut: number
  olderClaim?: { claimedAt: number; earlierAt: number }
}

interface Recovering {
  outage: Outage
  sampled: boolean
  unconfirmed: { at: number; returning: number[] } | undefined
  recovery: Recovery
}

interface SlotTrack {
  changes: { at: number; live: boolean }[]
  next: number
  live: boolean
  releasedAt: number | null
  out: OutInterval | undefined
}

export function checkSlotReturns(
  stock: number,
  { from, to, samples }: SlotSampling,
  changes: readonly SlotChange[],
  faults: boolean,
  outages: readonly Outage[],
): SlotReturns {
  const tracks = new Map<number, SlotTrack>()
  for (let slot = 1; slot <= stock; slot += 1) tracks.set(slot, { changes: [], next: 0, live: false, releasedAt: null, out: undefined })
  for (const change of changes) {
    tracks.get(change.slot)?.changes.push({ at: change.at.getTime(), live: change.live })
  }

  const violations: Violation[] = []
  let longestOutMs = 0
  const close = (slot: number, out: OutInterval, endedAt: number, inserted = false) => {
    longestOutMs = Math.max(longestOutMs, endedAt - out.startedAt)
    for (const broken of boundsBroken(out, endedAt, inserted, faults)) {
      violations.push({
        invariant: 'I2',
        message: `slot ${String(slot)} ${broken.message}`,
        ...(broken.clockCauses.length > 0 && { clockCauses: broken.clockCauses }),
      })
    }
  }

  const recovering = outages.map((outage): Recovering => ({ outage, sampled: false, unconfirmed: undefined, recovery: recoveryFrom(outage, changes) }))
  const ordered = [...samples].sort((a, b) => a.at - b.at)
  let previousAt = from
  for (const sample of ordered) {
    const missingSince = outages.find(({ downSince, answeredAt }) => downSince < sample.at && answeredAt > previousAt)?.downSince ?? sample.at
    previousAt = sample.at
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
      track.out ??= startOut(track, claimedAt, sample.at, missingSince)
      if (track.out.kind === 'release' && track.out.samplesOut < 2 && claimedAt !== undefined) {
        track.out.olderClaim ??= { claimedAt, earlierAt: track.out.samplesOut === 0 ? track.out.startedAt : track.out.firstSeenAt }
      }
      track.out.samplesOut += 1
      track.out.lastSeenAt = sample.at
    }
    for (const open of recovering) {
      const { answerSentAt, answeredAt } = open.outage
      if (sample.at < answerSentAt || open.recovery.matchedAfterMs !== null) continue
      const { unconfirmed } = open
      open.unconfirmed = undefined
      if (unconfirmed?.returning.every((slot) => tracks.get(slot)?.live === true || !missingFrom(sample, slot))) {
        open.recovery.matchedAfterMs = unconfirmed.at - answerSentAt
        continue
      }
      const { wrong, returning } = assessed(tracks, sample, answeredAt)
      if (!open.sampled) {
        open.sampled = true
        open.recovery.heldInSet = [...wrong].filter((slot) => tracks.get(slot)?.live).length
        open.recovery.missing = wrong.size - open.recovery.heldInSet
      }
      if (wrong.size > 0) continue
      if (returning.length === 0) open.recovery.matchedAfterMs = sample.at - answerSentAt
      else open.unconfirmed = { at: sample.at, returning }
    }
  }

  const times = ordered.map((sample) => sample.at)
  const last = times.at(-1) ?? -Infinity
  for (const [slot, track] of tracks) if (track.out) close(slot, track.out, last)
  const longestGapMs = longestGap(times, from, to)
  return { violations, longestOutMs, longestGapMs, sparse: sparseSlotSamples(times, from, to, outages), recoveries: recovering.map(({ recovery }) => recovery) }
}

function recoveryFrom({ downSince, answerSentAt, lostSince }: Outage, changes: readonly SlotChange[]): Recovery {
  const committedInLostWindow =
    lostSince === null ? null : changes.filter(({ live, at }) => live && at.getTime() > lostSince && at.getTime() <= downSince).length
  return { answerSentAt, heldInSet: 0, missing: 0, matchedAfterMs: null, committedInLostWindow }
}

const missingFrom = (sample: SlotSample, slot: number) => !sample.free.has(slot) && !sample.pending.has(slot)

function assessed(tracks: ReadonlyMap<number, SlotTrack>, sample: SlotSample, answeredAt: number): { wrong: Set<number>; returning: number[] } {
  const wrong = new Set<number>()
  const returning: number[] = []
  for (const [slot, { live, releasedAt }] of tracks) {
    if (live ? !sample.free.has(slot) : !missingFrom(sample, slot)) continue
    const onItsWay = !live && releasedAt !== null && releasedAt >= answeredAt && releasedAt > sample.at - slotSampleEveryMs
    if (onItsWay) returning.push(slot)
    else wrong.add(slot)
  }
  return { wrong, returning }
}

const seenBy = (change: { at: number; live: boolean }, sampledAt: number) => change.at < sampledAt || (change.at === sampledAt && change.live)

function* changesUntil(track: SlotTrack, until: number): Generator<{ at: number; live: boolean }> {
  for (let change = track.changes[track.next]; change && seenBy(change, until); change = track.changes[track.next]) {
    track.next += 1
    yield change
  }
}

function startOut(track: SlotTrack, claimedAt: number | undefined, seenAt: number, missingSince: number): OutInterval {
  if (claimedAt !== undefined && (track.releasedAt === null || claimedAt >= track.releasedAt)) {
    return { kind: 'pop', startedAt: claimedAt, firstSeenAt: seenAt, lastSeenAt: seenAt, samplesOut: 0 }
  }
  if (track.releasedAt !== null) return { kind: 'release', startedAt: track.releasedAt, firstSeenAt: seenAt, lastSeenAt: seenAt, samplesOut: 0 }
  return { kind: 'unexplained', startedAt: missingSince, firstSeenAt: seenAt, lastSeenAt: seenAt, samplesOut: 0 }
}

interface BrokenBound {
  message: string
  clockCauses: ClockCause[]
}

function boundsBroken(out: OutInterval, endedAt: number, inserted: boolean, faults: boolean): BrokenBound[] {
  return [faults ? undefined : kindBoundBroken(out, endedAt, inserted), reconcilerBoundBroken(out, endedAt)].filter((broken) => broken !== undefined)
}

const secondsOut = (out: OutInterval, endedAt: number) => ((endedAt - out.startedAt) / 1000).toFixed(1)

function kindBoundBroken(out: OutInterval, endedAt: number, inserted: boolean): BrokenBound | undefined {
  if (out.kind === 'release' && out.samplesOut > 1) {
    return { message: `was still out of the set two samples after its release`, clockCauses: releaseCauses(out, endedAt, inserted) }
  }
  if (out.kind === 'pop' && endedAt - out.startedAt > longestPurchaseMs) {
    return {
      message: `was popped and not given back for ${secondsOut(out, endedAt)} s, longer than a purchase may take`,
      clockCauses: [overrun(endedAt * 1000, (out.startedAt + longestPurchaseMs) * 1000, longestPurchaseMs, millisecondStampUs)],
    }
  }
  if (out.kind === 'unexplained') {
    return {
      message: `left the set with no release and no claim in a run without faults`,
      clockCauses: inserted ? [inversion(out.startedAt * 1000, endedAt * 1000, millisecondStampUs)] : [],
    }
  }
  return undefined
}

function reconcilerBoundBroken(out: OutInterval, endedAt: number): BrokenBound | undefined {
  if (endedAt - out.startedAt <= anyRunBoundMs) return undefined
  return {
    message: `was out of the set for ${secondsOut(out, endedAt)} s, longer than the reconciler's bound`,
    clockCauses: [overrun(endedAt * 1000, (out.startedAt + anyRunBoundMs) * 1000, anyRunBoundMs, millisecondStampUs)],
  }
}

function releaseCauses({ startedAt, firstSeenAt, lastSeenAt, samplesOut, olderClaim }: OutInterval, endedAt: number, inserted: boolean): ClockInversion[] {
  const twoSamples = samplesOut === 2
  return [
    ...(olderClaim ? [inversion(olderClaim.claimedAt * 1000, olderClaim.earlierAt * 1000, millisecondStampUs)] : []),
    ...(twoSamples ? [inversion(startedAt * 1000, firstSeenAt * 1000, millisecondStampUs)] : []),
    ...(twoSamples && inserted ? [inversion(lastSeenAt * 1000, endedAt * 1000, millisecondStampUs)] : []),
  ]
}
