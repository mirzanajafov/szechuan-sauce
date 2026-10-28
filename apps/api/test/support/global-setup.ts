import type { TestProject } from 'vitest/node'
import { buildMigratedDatabase, databaseExists, migrationsHash } from '../../prisma/databases.ts'
import { adminUrl } from './database.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    templateDatabase: string
  }
}

export default async function setup(project: TestProject): Promise<void> {
  const template = `szechuan_template_${migrationsHash()}`
  if (!(await databaseExists(adminUrl, template))) await buildMigratedDatabase(adminUrl, template)
  project.provide('templateDatabase', template)
}
