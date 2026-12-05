import { describe, expect, it } from 'vitest'
import { dropOptions, fleetOf, share } from '../src/arguments.ts'

describe("the drop script's options", () => {
  it('read a fleet, with :signup when the account limit is on', () => {
    expect(fleetOf(undefined, undefined, 'usage')).toBeUndefined()
    expect(fleetOf('1000', undefined, 'usage')).toEqual({ addresses: 1000, signsUp: false, swarmLeadMs: 0 })
    expect(fleetOf('20:signup', undefined, 'usage')).toEqual({ addresses: 20, signsUp: true, swarmLeadMs: 0 })
    expect(() => fleetOf('20:sometimes', undefined, 'usage')).toThrow('usage')
    expect(() => fleetOf('none', undefined, 'usage')).toThrow('usage')
  })

  it("read the swarm's lead on the start as a whole number of milliseconds under the hammer's 2 s, and only for a fleet", () => {
    expect(fleetOf('20:signup', '150', 'usage')).toEqual({ addresses: 20, signsUp: true, swarmLeadMs: 150 })
    expect(fleetOf('20:signup', '1999', 'usage')?.swarmLeadMs).toBe(1999)
    for (const lead of ['0', '-150', '1.5', 'early', '2000', '15000']) expect(() => fleetOf('1000', lead, 'usage')).toThrow('usage')
    expect(() => fleetOf(undefined, '150', 'usage')).toThrow('usage')
  })

  it('read a share from 0 to 1 and nothing else', () => {
    expect([share('0', 'usage'), share('0.5', 'usage'), share('1', 'usage'), share('1.0', 'usage')]).toEqual([0, 0.5, 1, 1])
    for (const value of [undefined, '', '1.5', '-0.1', '.5', 'half', '0.5x']) expect(() => share(value, 'usage')).toThrow('usage')
  })

  it('take the early share with a room and only with one, and move nobody early without a room', () => {
    expect(dropOptions([], false, 'usage')).toEqual({ fleet: undefined, earlyShare: 0 })
    expect(dropOptions(['--fleet', '20:signup', '--early-share', '0.5'], true, 'usage')).toEqual({
      fleet: { addresses: 20, signsUp: true, swarmLeadMs: 0 },
      earlyShare: 0.5,
    })
    expect(dropOptions(['--fleet', '1000'], false, 'usage')).toEqual({ fleet: { addresses: 1000, signsUp: false, swarmLeadMs: 0 }, earlyShare: 0 })
    expect(() => dropOptions(['--early-share', '0.5'], false, 'usage')).toThrow('usage')
    expect(() => dropOptions([], true, 'usage')).toThrow('usage')
    expect(() => dropOptions(['--early-share', '0.5', '--bogus'], true, 'usage')).toThrow('usage')
    expect(() => dropOptions(['1000'], false, 'usage')).toThrow('usage')
  })

  it("take the swarm's lead only without a room, where the swarm presses buy itself rather than joining a line", () => {
    expect(dropOptions(['--fleet', '1000:signup', '--swarm-lead-ms', '150'], false, 'usage').fleet).toEqual({
      addresses: 1000,
      signsUp: true,
      swarmLeadMs: 150,
    })
    expect(() => dropOptions(['--fleet', '1000:signup', '--swarm-lead-ms', '150', '--early-share', '0.5'], true, 'usage')).toThrow('usage')
  })
})
