import type { TestProject } from 'vitest/node'
import { dropLeftoverTestDatabases, ensureMigratedDatabase, pointsAtLocalhost, testAdminUrl, testTemplate } from '@szechuan/db'

declare module 'vitest' {
  export interface ProvidedContext {
    templateDatabase: string
  }
}

export default async function setup(project: TestProject): Promise<void> {
  if (pointsAtLocalhost(testAdminUrl)) {
    const dropped = await dropLeftoverTestDatabases(testAdminUrl, new Date())
    if (dropped.length > 0) console.info(`dropped leftover test databases: ${dropped.join(', ')}`)
  }
  const template = testTemplate()
  await ensureMigratedDatabase(testAdminUrl, template)
  project.provide('templateDatabase', template)
}
