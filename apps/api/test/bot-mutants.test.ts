import { describe, expect, it } from 'vitest'
import { botMutants, botMutantsFrom } from './mutants/bots.ts'

describe("the mutants image's MUTANTS", () => {
  it('names M12 as trusting every hop, with nothing swapped for it', () => {
    expect(botMutantsFrom('M12')).toEqual({ swaps: [], trustsEveryHop: true })
  })

  it('swaps in each named mutant, in the order named, alongside M12 or without it', () => {
    expect(botMutantsFrom('M13,M15')).toEqual({ swaps: [botMutants.M13, botMutants.M15], trustsEveryHop: false })
    expect(botMutantsFrom('M12,M14')).toEqual({ swaps: [botMutants.M14], trustsEveryHop: true })
  })

  it('refuses to serve no mutant or one it does not know, naming the stranger', () => {
    expect(() => botMutantsFrom(undefined)).toThrow('MUTANTS must name the mutants this image serves, from M12, M13, M14, M15')
    expect(() => botMutantsFrom('')).toThrow('MUTANTS must name the mutants this image serves')
    expect(() => botMutantsFrom('M13,M9')).toThrow('MUTANTS names M9, and the mutants are M12, M13, M14, M15')
  })
})
