import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { holding } from '../src/lock.ts'

function aLock(): string {
  return join(mkdtempSync(join(tmpdir(), 'lab-lock-')), 'lab.lock')
}

function lapse(lock: string): void {
  const lapsed = new Date(Date.now() - 61_000)
  utimesSync(lock, lapsed, lapsed)
}

describe('the lab lock', () => {
  it('refuses to start while another command keeps renewing it', async () => {
    const lock = aLock()
    writeFileSync(lock, 'other')

    await expect(holding(() => Promise.resolve('ran'), lock)).rejects.toThrow('starting now would remove its containers')
  })

  it('takes over a lock whose holder stopped renewing it a minute ago', async () => {
    const lock = aLock()
    writeFileSync(lock, 'other')
    lapse(lock)

    await expect(holding(() => Promise.resolve('ran'), lock)).resolves.toBe('ran')
  })

  it('lets the next command start once the work is done, whether it succeeded or not', async () => {
    const lock = aLock()
    await expect(holding(() => Promise.reject(new Error('failed')), lock)).rejects.toThrow('failed')

    expect(existsSync(lock)).toBe(false)
  })

  it('leaves alone a lock that another command took over while the work ran', async () => {
    const lock = aLock()
    await holding(() => {
      lapse(lock)
      writeFileSync(lock, 'other')
      return Promise.resolve()
    }, lock)

    expect(readFileSync(lock, 'utf8')).toBe('other')
  })
})
