import type { TestProject } from 'vitest/node'
import { ensureMigratedDatabase, migrationsHash } from '@szechuan/db'
import { adminUrl } from './database.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    templateDatabase: string
  }
}

export default async function setup(project: TestProject): Promise<void> {
  const template = `szechuan_template_${migrationsHash()}`
  await ensureMigratedDatabase(adminUrl, template)
  project.provide('templateDatabase', template)
}
