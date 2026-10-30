import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { repo } from './repo.ts'

const day = new Date().toISOString().slice(0, 10)

function writeInto(directory: string, file: string, contents: string): void {
  const path = join(repo, directory, day)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, file), contents)
}

export function writeRaw(experiment: string, name: string, measured: unknown): void {
  writeInto(join('bench/raw', experiment), `${name}.json`, JSON.stringify(measured))
}

export function writeSummary(experiment: string, name: string, summary: unknown): void {
  writeInto(join('bench/results', experiment), `${name}.json`, `${JSON.stringify(summary, null, 2)}\n`)
}

export function progress(message: string): void {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`)
}
