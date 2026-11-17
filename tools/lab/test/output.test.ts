import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { newestRecord, renameOver } from '../src/output.ts'

const failing = (code: string) => Object.assign(new Error(`${code}: rename failed`), { code })

describe('renaming a written file over its target', () => {
  it('tries again while another process holds the target, as Defender or the indexer does on Windows', () => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      let calls = 0
      renameOver('a.tmp', 'a.json', () => {
        calls += 1
        if (calls < 3) throw failing(code)
      })
      expect(calls).toBe(3)
    }
  })

  it('gives up after its time, and at once on any other error', () => {
    let calls = 0
    const locked = () => {
      calls += 1
      throw failing('EPERM')
    }
    expect(() => {
      renameOver('a.tmp', 'a.json', locked, 120)
    }).toThrow('EPERM')
    expect(calls).toBeGreaterThan(1)
    calls = 0
    expect(() => {
      renameOver('a.tmp', 'a.json', () => {
        calls += 1
        throw failing('ENOENT')
      })
    }).toThrow('ENOENT')
    expect(calls).toBe(1)
  })
})

describe('finding the record a run resumes from', () => {
  const folder = (...files: string[]) => {
    const directory = mkdtempSync(join(tmpdir(), 'records-'))
    for (const file of files) {
      mkdirSync(join(directory, file, '..'), { recursive: true })
      writeFileSync(join(directory, file), '{}')
    }
    return directory
  }

  it('takes the newest day that holds it, and nothing when no day does', () => {
    const directory = folder('2026-11-17/campaign-7.json', '2026-11-18/campaign-7.json', '2026-11-19/campaign-8.json')
    expect(newestRecord(directory, 'campaign-7')).toBe(join(directory, '2026-11-18', 'campaign-7.json'))
    expect(newestRecord(directory, 'campaign-9')).toBeUndefined()
    expect(newestRecord(join(directory, 'missing'), 'campaign-7')).toBeUndefined()
  })

  it('refuses a gzipped record in any day, which would otherwise start the record again from its first run', () => {
    const directory = folder('2026-11-17/campaign-7.json.gz', '2026-11-18/campaign-7.json')
    expect(() => newestRecord(directory, 'campaign-7')).toThrow('gunzip')
  })
})
