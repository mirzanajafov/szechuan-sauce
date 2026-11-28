import { describe, expect, it } from 'vitest'
import { builtFor } from '../src/lab.ts'
import { capacityPlan, dropPlan } from '../src/runs.ts'

describe('the lab', () => {
  it('builds the mutants image only for a run with a mutated drop, so a record never names an image the run never had', () => {
    const mutants = ['M13'] as const
    expect(builtFor([])).toEqual(['api', 'loadgen'])
    expect(builtFor([dropPlan('update', 10_000, 1000), capacityPlan('update', 1600)])).toEqual(['api', 'loadgen'])
    expect(builtFor([{ ...dropPlan('update', 10_000, 1000), mutants }])).toEqual(['api', 'loadgen', 'apiMutants'])
  })
})
