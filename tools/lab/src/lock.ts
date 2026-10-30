import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { repo } from './repo.ts'

const labLock = join(repo, 'bench', 'raw', 'lab.lock')
const leaseMs = 60_000
const renewMs = 10_000

export async function holding<T>(lock: string, work: () => Promise<T>): Promise<T> {
  const renewedAt = statSync(lock, { throwIfNoEntry: false })?.mtimeMs
  if (renewedAt !== undefined && Date.now() - renewedAt < leaseMs)
    throw new Error(
      `another lab command renewed ${lock} ${String(Math.round((Date.now() - renewedAt) / 1000))} s ago, and starting now would remove its containers`,
    )
  mkdirSync(dirname(lock), { recursive: true })
  rmSync(lock, { force: true })
  writeFileSync(lock, String(process.pid), { flag: 'wx' })
  const renew = setInterval(() => {
    const now = new Date()
    utimesSync(lock, now, now)
  }, renewMs)
  try {
    return await work()
  } finally {
    clearInterval(renew)
    rmSync(lock, { force: true })
  }
}

export function holdingLab<T>(work: () => Promise<T>): Promise<T> {
  return holding(labLock, work)
}
