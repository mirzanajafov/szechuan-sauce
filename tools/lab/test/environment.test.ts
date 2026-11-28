import { describe, expect, it } from 'vitest'
import { parseCpuSets } from '../src/environment.ts'

describe("Windows' CPU sets", () => {
  it('read each logical processor with its group, the core it sits on and its efficiency class, so two threads of one core show as one core', () => {
    expect(parseCpuSets('0 0 0 1\r\n1 0 0 1\r\n8 0 8 0\r\n\r\n')).toEqual([
      { processor: 0, group: 0, core: 0, efficiencyClass: 1 },
      { processor: 1, group: 0, core: 0, efficiencyClass: 1 },
      { processor: 8, group: 0, core: 8, efficiencyClass: 0 },
    ])
  })

  it('refuse a line that is not four numbers', () => {
    expect(() => parseCpuSets('0 0 0\n')).toThrow('cannot read a CPU set from "0 0 0"')
    expect(() => parseCpuSets('0 0 0 1 7\n')).toThrow('cannot read a CPU set')
    expect(() => parseCpuSets('0 0 x 1\n')).toThrow('cannot read a CPU set')
  })
})
