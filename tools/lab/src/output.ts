import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { repo } from './repo.ts'

const day = new Date().toISOString().slice(0, 10)

const lockedByAnotherProcess = new Set(['EPERM', 'EACCES', 'EBUSY'])
const renameRetryMs = 50

export function renameOver(from: string, to: string, rename: (from: string, to: string) => void = renameSync, withinMs = 1000): void {
  const deadline = Date.now() + withinMs
  for (;;) {
    try {
      rename(from, to)
      return
    } catch (error) {
      const locked = error instanceof Error && 'code' in error && lockedByAnotherProcess.has(String(error.code))
      if (!locked || Date.now() >= deadline) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, renameRetryMs)
    }
  }
}

function writeTo(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const written = `${path}.${String(process.pid)}.tmp`
  writeFileSync(written, contents)
  renameOver(written, path)
}

export function rawPath(experiment: string, name: string): string {
  return join(repo, 'bench/raw', experiment, day, `${name}.json`)
}

export function writeRaw(experiment: string, name: string, measured: unknown): void {
  writeTo(rawPath(experiment, name), JSON.stringify(measured))
}

export function newestRecord(directory: string, name: string): string | undefined {
  if (!existsSync(directory)) return undefined
  const days = readdirSync(directory).sort()
  const gzipped = days.find((day) => existsSync(join(directory, day, `${name}.json.gz`)))
  if (gzipped !== undefined)
    throw new Error(`${join(directory, gzipped, name)}.json.gz is gzipped, so gunzip it before going on, or the record would start again`)
  const newest = days.filter((day) => existsSync(join(directory, day, `${name}.json`))).at(-1)
  return newest === undefined ? undefined : join(directory, newest, `${name}.json`)
}

export function readRaw(experiment: string, name: string): unknown {
  const path = newestRecord(join(repo, 'bench/raw', experiment), name)
  return path === undefined ? undefined : JSON.parse(readFileSync(path, 'utf8'))
}

export function unread(reason: unknown): string {
  return `could not be read: ${String(reason)}`
}

export function writeSummary(experiment: string, name: string, summary: unknown): void {
  writeTo(join(repo, 'bench/results', experiment, day, `${name}.json`), `${JSON.stringify(summary, null, 2)}\n`)
}

export function progress(message: string): void {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`)
}

export function readSummaries(experiment: string, prefix: string): unknown[] {
  const directory = join(repo, 'bench/results', experiment)
  if (!existsSync(directory)) return []
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.split('/').at(-1)?.startsWith(prefix) === true && file.endsWith('.json'))
    .map((file): unknown => JSON.parse(readFileSync(join(directory, file), 'utf8')))
}
