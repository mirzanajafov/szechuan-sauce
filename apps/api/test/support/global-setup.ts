import type { TestProject } from 'vitest/node'
import { ensureMigratedDatabase, migrationsHash, testAdminUrl } from '@szechuan/db'

declare module 'vitest' {
  export interface ProvidedContext {
    templateDatabase: string
  }
}

export default async function setup(project: TestProject): Promise<void> {
  const template = `szechuan_template_${migrationsHash()}`
  await ensureMigratedDatabase(testAdminUrl, template)
  project.provide('templateDatabase', template)
}
