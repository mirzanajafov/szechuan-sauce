import { readFileSync } from 'node:fs'
import { repoFiles } from './repo-files.ts'
import { findClockReads } from './sql-clocks.ts'

const statementSources = /^(apps|packages)\/[^/]+\/src\/.+\.ts$/

const found = repoFiles()
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => statementSources.test(file))
  .flatMap((file) => findClockReads(file, readFileSync(file, 'utf8')).map((problem) => `${file}: ${problem}`))

if (found.length > 0) {
  console.error(['Clock reads found in SQL:', ...found].join('\n'))
  process.exitCode = 1
}
