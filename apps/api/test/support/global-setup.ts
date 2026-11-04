import type { TestProject } from 'vitest/node'
import { ensureMigratedDatabase, testAdminUrl, testTemplate } from '@szechuan/db'
import { dropLeftoversOnThisMachine } from './test-databases.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    templateDatabase: string
  }
}

export default async function setup(project: TestProject): Promise<void> {
  const cleanup = await dropLeftoversOnThisMachine(testAdminUrl, new Date())
  if (cleanup.kind === 'skipped') console.warn(`left leftover test databases alone, because ${cleanup.host} is not this machine`)
  else if (cleanup.dropped.length > 0) console.info(`dropped leftover test databases: ${cleanup.dropped.join(', ')}`)
  const template = testTemplate()
  await ensureMigratedDatabase(testAdminUrl, template)
  project.provide('templateDatabase', template)
}
