import { describe, expect, it } from 'vitest'
import { parseSlotSample, sparseSlotSamples } from '../src/slot-samples.ts'

describe("a sample of Redis's slots", () => {
  it("reads Redis's clock, the free set and each pending claim with its claim time", () => {
    expect(parseSlotSample(['1793602979', '288123', ['3', '1'], ['5', '1793602970000']])).toEqual({
      at: 1_793_602_979_288,
      free: new Set([1, 3]),
      pending: new Map([[5, 1_793_602_970_000]]),
    })
  })

  it.each([
    ['too few values', ['1', '2', []]],
    ['a time that is not text', [1, '2', [], []]],
    ['a pending claim without its time', ['1', '2', [], ['5']]],
    ['a slot that is not a whole number', ['1', '2', ['1', ''], []]],
    ['a claim time that is not a whole number', ['1', '2', [], ['5', 'nan']]],
    ['something that is not a list', 'OK'],
  ])('refuses a reply with %s', (_, reply) => {
    expect(() => parseSlotSample(reply)).toThrow(/slot sample/)
  })
})

describe('slot samples too sparse to judge by', () => {
  const t0 = Date.UTC(2026, 10, 8, 12)
  const at = (...ms: number[]) => ms.map((offset) => t0 + offset)
  const every100Until = (untilMs: number, ...holes: [number, number][]) =>
    at(...Array.from({ length: untilMs / 100 + 1 }, (_, index) => index * 100).filter((ms) => !holes.some(([after, before]) => ms > after && ms < before)))
  const anOutage = (downMs: number, answeredMs: number) => ({
    downSince: t0 + downMs,
    answerSentAt: t0 + answeredMs,
    answeredAt: t0 + answeredMs,
    lostSince: null,
  })

  it('are ones with a gap past one missed sample, at the start of the window, between samples or at its end, since a longer gap stretches the release bound', () => {
    expect(sparseSlotSamples(at(0, 200, 450, 700), t0, t0 + 900, [])).toBeNull()
    expect(sparseSlotSamples(at(0, 251), t0, t0 + 300, [])).toBe(
      'the slot sampler went 251 ms without a sample, more than the one missed sample the release bound allows',
    )
    expect(sparseSlotSamples(at(300), t0, t0 + 400, [])).toBe(
      'the slot sampler went 300 ms without a sample, more than the one missed sample the release bound allows',
    )
    expect(sparseSlotSamples(at(0, 100), t0, t0 + 400, [])).toBe(
      'the slot sampler went 300 ms without a sample, more than the one missed sample the release bound allows',
    )
  })

  it("excuse one gap across each of Redis's outages, up to the outage and one missed sample, and hold every other gap as in any run", () => {
    const outage = anOutage(1050, 2050)

    expect(sparseSlotSamples(every100Until(3000, [1000, 2200]), t0, t0 + 3000, [outage])).toBeNull()
    expect(sparseSlotSamples(every100Until(3000, [1000, 2400]), t0, t0 + 3000, [outage])).toBe(
      "the slot sampler went 1400 ms without a sample across Redis's outage of 1000 ms, more than the outage and one missed sample",
    )
    expect(sparseSlotSamples(every100Until(4000, [1000, 2200], [3000, 3400]), t0, t0 + 4000, [outage])).toBe(
      'the slot sampler went 400 ms without a sample, more than the one missed sample the release bound allows',
    )
    expect(sparseSlotSamples(every100Until(4000, [1000, 2200], [3000, 3400]), t0, t0 + 4000, [outage, anOutage(3050, 3250)])).toBeNull()
  })

  it('excuse only one gap per outage, so a second gap across the same outage, which a graceful stop can leave when a sample lands during its shutdown, is held like any other', () => {
    expect(sparseSlotSamples(every100Until(3000, [1000, 1600], [1600, 2200]), t0, t0 + 3000, [anOutage(1050, 2050)])).toBe(
      'the slot sampler went 600 ms without a sample, more than the one missed sample the release bound allows',
    )
  })

  it("leave an outage's excuse to the long gap across it, however many short gaps touch the outage first", () => {
    expect(sparseSlotSamples(every100Until(3000, [1100, 2200]), t0, t0 + 3000, [anOutage(1050, 2050)])).toBeNull()
  })

  it("hold a gap that misses every outage to one missed sample, even while an outage's excuse is still unused", () => {
    expect(sparseSlotSamples(every100Until(4000, [2500, 2900]), t0, t0 + 4000, [anOutage(1050, 2050)])).toBe(
      'the slot sampler went 400 ms without a sample, more than the one missed sample the release bound allows',
    )
  })

  it("call a gap across an outage longer than the reconciler's bound too sparse, however long the outage, since that gap could hide a lost slot", () => {
    expect(sparseSlotSamples(every100Until(14_000, [400, 12_900]), t0, t0 + 14_000, [anOutage(500, 12_600)])).toBe(
      "the slot sampler went 12500 ms without a sample across Redis's outage, past the reconciler's 12 s bound",
    )
  })
})
