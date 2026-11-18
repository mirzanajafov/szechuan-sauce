import { describe, expect, it } from 'vitest'
import { dropOptions, fleetOf, share } from '../src/arguments.ts'

describe("the drop script's options", () => {
  it('read a fleet, with :signup when the account limit is on', () => {
    expect(fleetOf(undefined, 'usage')).toBeUndefined()
    expect(fleetOf('1000', 'usage')).toEqual({ addresses: 1000, signsUp: false })
    expect(fleetOf('20:signup', 'usage')).toEqual({ addresses: 20, signsUp: true })
    expect(() => fleetOf('20:sometimes', 'usage')).toThrow('usage')
    expect(() => fleetOf('none', 'usage')).toThrow('usage')
  })

  it('read a share from 0 to 1 and nothing else', () => {
    expect([share('0', 'usage'), share('0.5', 'usage'), share('1', 'usage'), share('1.0', 'usage')]).toEqual([0, 0.5, 1, 1])
    for (const value of [undefined, '', '1.5', '-0.1', '.5', 'half', '0.5x']) expect(() => share(value, 'usage')).toThrow('usage')
  })

  it('take the early share with a room and only with one, and move nobody early without a room', () => {
    expect(dropOptions([], false, 'usage')).toEqual({ fleet: undefined, earlyShare: 0 })
    expect(dropOptions(['--fleet', '20:signup', '--early-share', '0.5'], true, 'usage')).toEqual({ fleet: { addresses: 20, signsUp: true }, earlyShare: 0.5 })
    expect(dropOptions(['--fleet', '1000'], false, 'usage')).toEqual({ fleet: { addresses: 1000, signsUp: false }, earlyShare: 0 })
    expect(() => dropOptions(['--early-share', '0.5'], false, 'usage')).toThrow('usage')
    expect(() => dropOptions([], true, 'usage')).toThrow('usage')
    expect(() => dropOptions(['--early-share', '0.5', '--bogus'], true, 'usage')).toThrow('usage')
    expect(() => dropOptions(['1000'], false, 'usage')).toThrow('usage')
  })
})
