import { describe, expect, it } from 'vitest'
import { viewOf } from '../src/demo-view.ts'
import { aDropView } from './builders.ts'

describe('what the page reads from its stream', () => {
  it('reads a drop, no drop yet, and an unreachable API, and nothing else', () => {
    expect(viewOf(aDropView())).toEqual(aDropView())
    expect(viewOf({ state: 'none' })).toEqual({ state: 'none' })
    expect(viewOf({ state: 'unavailable' })).toEqual({ state: 'unavailable' })
    expect(viewOf({ state: 'drop', current: { drop: null } })).toBeUndefined()
    expect(viewOf({ state: 'gone' })).toBeUndefined()
    expect(viewOf('drop')).toBeUndefined()
  })
})
