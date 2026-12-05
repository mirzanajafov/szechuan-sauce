import { describe, expect, it } from 'vitest'
import { drawSoldOutPollMs } from '../src/room/room-line.ts'

describe('the pause drawn for a buyer told sold out for now that nothing coming back can reach', () => {
  it.each([
    [0, 5000, 'never sooner than half the admission window, so N of them cost at most N/5 polls a second'],
    [0.5, 5750, 'anywhere in between'],
    [1 - Number.EPSILON, 6499, 'at most 1.5 s more, so a wave told within 2 s comes back over about 3.5 s'],
  ])('turns a draw of %d into %d ms: %s', (draw, pauseMs) => {
    expect(drawSoldOutPollMs(() => draw)).toBe(pauseMs)
  })
})
