import { describe, expect, it } from 'vitest'
import { visibleIn } from '../src/snapshot.ts'

describe('which transactions a snapshot sees', () => {
  it('sees what committed before it and nothing that was running or started after it', () => {
    const visible = visibleIn('100:110:103,105')

    expect(['99', '103', '104', '105', '109', '110', '120'].map(visible)).toEqual([true, false, true, false, true, false, false])
  })

  it('places a 32-bit id from the change stream in the epoch of the snapshot, also across a wraparound', () => {
    const epoch = 1n << 32n
    const visible = visibleIn(`${String(epoch + 5n)}:${String(epoch + 10n)}:`)

    expect(['4', '7', '12', String(epoch - 3n)].map(visible)).toEqual([true, true, false, true])
  })
})
