import type { DemoVerdict } from '@szechuan/contracts'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Demo } from '../src/app/demo.tsx'
import { aSettledDropView } from './builders.ts'

const pageWith = (verdict: DemoVerdict) => renderToStaticMarkup(createElement(Demo, { initial: aSettledDropView({ verdict }) }))

describe("a settled drop's verdict on the page", () => {
  it('says no verdict is kept, and not that the check has yet to report, once the verdict is missing', () => {
    const page = pageWith({ state: 'missing' })

    expect(page).toContain('No verdict is kept for this drop.')
    expect(page).not.toContain('has not reported')
  })

  it('says the check has not reported yet while the verdict is pending', () => {
    expect(pageWith({ state: 'pending' })).toContain('The check has not reported on this drop yet.')
  })
})
