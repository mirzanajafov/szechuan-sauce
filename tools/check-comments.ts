import { globSync, readFileSync } from 'node:fs'

interface CommentRule {
  patterns: string[]
  comment: RegExp
}

const skipped = ['**/node_modules/**', '**/dist/**', '.git/**']

const rules: CommentRule[] = [
  { patterns: ['**/*.sql', '**/*.lua'], comment: /--|\/\*/ },
  { patterns: ['**/*.{yml,yaml,toml,sh}', '**/Dockerfile', '**/.{gitignore,dockerignore,prettierignore,gitattributes,npmrc}'], comment: /(^|\s)#/ },
  { patterns: ['**/*.svg'], comment: /<!--/ },
]

const found: string[] = []

for (const { patterns, comment } of rules) {
  for (const file of globSync(patterns, { exclude: skipped })) {
    for (const [index, line] of readFileSync(file, 'utf8').split('\n').entries()) {
      const shebang = index === 0 && line.startsWith('#!')
      if (!shebang && comment.test(line)) found.push(`${file}:${String(index + 1)}: ${line.trim()}`)
    }
  }
}

for (const file of globSync('**/*.json', { exclude: skipped })) {
  try {
    JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    found.push(`${file}: not strict JSON, so it may hold comments`)
  }
}

if (found.length > 0) {
  console.error(['Comments found:', ...found].join('\n'))
  process.exitCode = 1
}
