import { existsSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { holding } from '../src/lock.ts'

function aLock(): string {
  return join(mkdtempSync(join(tmpdir(), 'lab-lock-')), 'lab.lock')
}

describe('the lab lock', () => {
  it('refuses to start while another command keeps renewing it', async () => {
    const lock = aLock()
    writeFileSync(lock, '1')

    await expect(holding(lock, () => Promise.resolve('ran'))).rejects.toThrow('starting now would remove its containers')
  })

  it('takes over a lock whose holder stopped renewing it a minute ago', async () => {
    const lock = aLock()
    writeFileSync(lock, '1')
    const lapsed = new Date(Date.now() - 61_000)
    utimesSync(lock, lapsed, lapsed)

    await expect(holding(lock, () => Promise.resolve('ran'))).resolves.toBe('ran')
  })

  it('lets the next command start once the work is done, whether it succeeded or not', async () => {
    const lock = aLock()
    await expect(holding(lock, () => Promise.reject(new Error('failed')))).rejects.toThrow('failed')

    expect(existsSync(lock)).toBe(false)
  })
})
