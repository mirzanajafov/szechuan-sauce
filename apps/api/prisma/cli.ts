import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const apiDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const prismaCli = join(dirname(createRequire(import.meta.url).resolve('prisma/package.json')), 'build', 'index.js')

export function runPrisma(args: string[], env: Record<string, string>): string {
  return execFileSync(process.execPath, [prismaCli, ...args], { cwd: apiDir, env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe' })
}

export function migrate(databaseUrl: string): void {
  runPrisma(['migrate', 'deploy'], { DATABASE_URL: databaseUrl })
}
