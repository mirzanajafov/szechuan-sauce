import { describe, expect, it } from 'vitest'
import { admitForMs } from '../src/room/room-admissions.ts'
import { soldOutPollMs } from '../src/room/room-line.ts'

describe('the pause a buyer told sold out for now waits before asking again', () => {
  it.each([
    [0, 5000],
    [0.5, 5750],
    [1 - Number.EPSILON, 6499],
  ])('turns a draw of %d into %d ms', (draw, pauseMs) => {
    expect(soldOutPollMs(() => draw)).toBe(pauseMs)
  })

  it('is never shorter than half the admission window, so N buyers told it cost at most N/5 polls a second', () => {
    expect(soldOutPollMs(() => 0)).toBe(admitForMs / 2)
  })

  it('leaves at least 3.5 s of an admission to buy in, for a buyer who only hears of it on the poll after', () => {
    expect(admitForMs - soldOutPollMs(() => 1 - Number.EPSILON)).toBeGreaterThanOrEqual(3500)
  })
})
