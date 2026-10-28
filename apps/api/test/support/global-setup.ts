import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TestProject } from 'vitest/node'
import { migrate } from '../../prisma/cli.ts'
import { databaseUrl, uniqueDatabaseName, withAdmin } from './database.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    templateDatabase: string
  }
}

const migrations = fileURLToPath(new URL('../../prisma/migrations', import.meta.url))

export default async function setup(project: TestProject): Promise<void> {
  const template = `szechuan_template_${migrationsHash()}`
  const exists = await withAdmin(async (admin) => (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [template])).rowCount === 1)
  if (!exists) {
    const building = uniqueDatabaseName('szechuan_building')
    await withAdmin((admin) => admin.query(`CREATE DATABASE ${building}`))
    migrate(databaseUrl(building))
    await withAdmin((admin) => admin.query(`ALTER DATABASE ${building} RENAME TO ${template}`))
  }
  project.provide('templateDatabase', template)
}

function migrationsHash(): string {
  const hash = createHash('sha256')
  for (const file of readdirSync(migrations, { recursive: true, encoding: 'utf8' }).sort()) {
    if (file.endsWith('.sql') || file.endsWith('.toml')) hash.update(file).update(readFileSync(join(migrations, file)))
  }
  return hash.digest('hex').slice(0, 16)
}
