import type { DemoLive } from '@szechuan/contracts'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Demo } from '../src/app/demo.tsx'
import type { DemoView } from '../src/demo-view.ts'
import { aDrop, aSettledDropView } from './builders.ts'

const pageOf = (view: DemoView) => renderToStaticMarkup(createElement(Demo, { initial: view }))

describe("a settled drop's verdict on the page", () => {
  it('says no verdict is kept, and not that the check has yet to report, once the verdict is missing', () => {
    const page = pageOf(aSettledDropView({ verdict: { state: 'missing' } }))

    expect(page).toContain('No verdict is kept for this drop.')
    expect(page).not.toContain('has not reported')
  })

  it('says the check has not reported yet while the verdict is pending', () => {
    expect(pageOf(aSettledDropView({ verdict: { state: 'pending' } }))).toContain('The check has not reported on this drop yet.')
  })
})

describe("a settled room drop's line on the page", () => {
  const roomDrop = aDrop({ status: 'settled', room: true })
  const settledLive: Omit<DemoLive, 'line'> = { dropId: roomDrop.id, status: 'settled', sellable: 0, held: 0, confirmed: 1000, oversold: 0 }

  it('shows the counts the room left while they are kept', () => {
    const page = pageOf(aSettledDropView({ drop: roomDrop, live: { ...settledLive, line: { waiting: 0, admitted: 1063 } } }))

    expect(page).toContain('Let in')
    expect(page).not.toContain('counts are not kept')
  })

  it('says the counts are not kept once they are gone, rather than showing a line of zeros', () => {
    const page = pageOf(aSettledDropView({ drop: roomDrop, live: { ...settledLive, line: null } }))

    expect(page).toContain('counts are not kept for this drop.')
    expect(page).not.toContain('Let in')
  })
})
