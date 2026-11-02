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
  it('are ones with a gap past one missed sample, since a longer gap stretches the release bound', () => {
    expect(sparseSlotSamples(null)).toBeNull()
    expect(sparseSlotSamples(200)).toBeNull()
    expect(sparseSlotSamples(214)).toBeNull()
    expect(sparseSlotSamples(300)).toBe('the slot sampler went 300 ms without a sample, more than the one missed sample the release bound allows')
  })
})
