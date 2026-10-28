import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

interface CommentRule {
  name: RegExp
  comment: RegExp
}

const lintedByEslint = /\.(ts|tsx|js|mjs|cjs)$/

const rules: CommentRule[] = [
  { name: /\.(sql|lua)$/, comment: /--|\/\*/ },
  { name: /\.prisma$/, comment: /(^|\s)\/\// },
  { name: /\.css$/, comment: /\/\*/ },
  { name: /\.(svg|html|md)$/, comment: /<!--/ },
  { name: /\.(ya?ml|toml|sh)$|Dockerfile|^\.env|^\.(gitignore|dockerignore|prettierignore|gitattributes)$/, comment: /(^|\s)#/ },
]

function* filesUnder(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git'].includes(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* filesUnder(path)
    else yield path
  }
}

function filesToCheck(): string[] {
  if (!existsSync('.git')) return [...filesUnder('.')]
  const listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' })
  return listed.split('\0').filter((file) => file !== '' && existsSync(file))
}

const found: string[] = []

for (const file of filesToCheck()) {
  const name = basename(file)
  if (lintedByEslint.test(name)) continue
  if (name.endsWith('.json')) {
    try {
      JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      found.push(`${file}: not strict JSON, so it may hold comments`)
    }
    continue
  }
  const rule = rules.find((candidate) => candidate.name.test(name))
  if (!rule) {
    found.push(`${file}: no comment rule for this file type in tools/check-comments.ts`)
    continue
  }
  for (const [index, line] of readFileSync(file, 'utf8').split('\n').entries()) {
    const shebang = index === 0 && line.startsWith('#!')
    if (!shebang && rule.comment.test(line)) found.push(`${file}:${String(index + 1)}: ${line.trim()}`)
  }
}

if (found.length > 0) {
  console.error(['Comments found:', ...found].join('\n'))
  process.exitCode = 1
}
