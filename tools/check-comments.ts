import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { findComments } from './comments.ts'
import { repoFiles } from './repo-files.ts'

const found = repoFiles().flatMap((file) => findComments(basename(file), readFileSync(file, 'utf8')).map((problem) => `${file}: ${problem}`))

if (found.length > 0) {
  console.error(['Comments found:', ...found].join('\n'))
  process.exitCode = 1
}
