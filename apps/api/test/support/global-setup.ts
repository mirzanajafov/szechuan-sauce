import type { TestProject } from 'vitest/node'
import { ensureMigratedDatabase, testAdminUrl, testTemplate } from '@szechuan/db'

declare module 'vitest' {
  export interface ProvidedContext {
    templateDatabase: string
  }
}

export default async function setup(project: TestProject): Promise<void> {
  const template = testTemplate()
  await ensureMigratedDatabase(testAdminUrl, template)
  project.provide('templateDatabase', template)
}
