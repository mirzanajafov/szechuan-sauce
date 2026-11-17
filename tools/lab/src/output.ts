import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { repo } from './repo.ts'

const day = new Date().toISOString().slice(0, 10)

function writeTo(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const written = `${path}.${String(process.pid)}.tmp`
  writeFileSync(written, contents)
  renameSync(written, path)
}

export function rawPath(experiment: string, name: string): string {
  return join(repo, 'bench/raw', experiment, day, `${name}.json`)
}

export function writeRaw(experiment: string, name: string, measured: unknown): void {
  writeTo(rawPath(experiment, name), JSON.stringify(measured))
}

export function readRaw(experiment: string, name: string): unknown {
  const directory = join(repo, 'bench/raw', experiment)
  if (!existsSync(directory)) return undefined
  const newest = readdirSync(directory)
    .filter((day) => existsSync(join(directory, day, `${name}.json`)))
    .sort()
    .at(-1)
  return newest === undefined ? undefined : JSON.parse(readFileSync(join(directory, newest, `${name}.json`), 'utf8'))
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
