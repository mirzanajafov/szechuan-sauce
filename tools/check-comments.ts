import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

interface CommentRule {
  name: RegExp
  comment: RegExp
}

const skipped = new Set(['node_modules', 'dist', '.git'])

const rules: CommentRule[] = [
  { name: /\.(sql|lua)$/, comment: /--|\/\*/ },
  { name: /\.prisma$/, comment: /(^|\s)\/\// },
  { name: /\.css$/, comment: /\/\*/ },
  { name: /\.(ya?ml|toml|sh)$|^Dockerfile$|^\.env|^\.(gitignore|dockerignore|prettierignore|gitattributes|npmrc)$/, comment: /(^|\s)#/ },
  { name: /\.(svg|html)$/, comment: /<!--/ },
]

function* filesUnder(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipped.has(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* filesUnder(path)
    else yield path
  }
}

const found: string[] = []

for (const file of filesUnder('.')) {
  const name = basename(file)
  if (name.endsWith('.json')) {
    try {
      JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      found.push(`${file}: not strict JSON, so it may hold comments`)
    }
    continue
  }
  const rule = rules.find((candidate) => candidate.name.test(name))
  if (!rule) continue
  for (const [index, line] of readFileSync(file, 'utf8').split('\n').entries()) {
    const shebang = index === 0 && line.startsWith('#!')
    if (!shebang && rule.comment.test(line)) found.push(`${file}:${String(index + 1)}: ${line.trim()}`)
  }
}

if (found.length > 0) {
  console.error(['Comments found:', ...found].join('\n'))
  process.exitCode = 1
}
