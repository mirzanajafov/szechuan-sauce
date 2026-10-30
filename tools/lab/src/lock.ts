import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { repo } from './repo.ts'

const labLock = join(repo, 'bench', 'raw', 'lab.lock')
const leaseMs = 60_000
const renewMs = 10_000

function failedWith(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function created(lock: string, token: string): boolean {
  try {
    writeFileSync(lock, token, { flag: 'wx' })
    return true
  } catch (error) {
    if (failedWith(error, 'EEXIST')) return false
    throw error
  }
}

function holder(lock: string): string | undefined {
  try {
    return readFileSync(lock, 'utf8')
  } catch (error) {
    if (failedWith(error, 'ENOENT')) return undefined
    throw error
  }
}

function claim(lock: string, token: string): void {
  mkdirSync(dirname(lock), { recursive: true })
  if (created(lock, token)) return
  const renewedAt = statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0
  const age = Date.now() - renewedAt
  if (age < leaseMs)
    throw new Error(`another lab command renewed ${lock} ${String(Math.round(age / 1000))} s ago, and starting now would remove its containers`)
  rmSync(lock, { force: true })
  if (!created(lock, token)) throw new Error(`another lab command took over ${lock} first`)
}

export async function holding<T>(work: () => Promise<T>, lock = labLock): Promise<T> {
  const token = randomUUID()
  claim(lock, token)
  const renew = setInterval(() => {
    if (holder(lock) !== token) {
      clearInterval(renew)
      return
    }
    const now = new Date()
    utimesSync(lock, now, now)
  }, renewMs)
  try {
    return await work()
  } finally {
    clearInterval(renew)
    if (holder(lock) === token) rmSync(lock)
  }
}
