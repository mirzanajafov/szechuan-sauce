import { describe, expect, it } from 'vitest'
import { findComments } from '../comments.ts'

describe('the comment check', () => {
  it.each([
    ['query.sql', 'SELECT 1 -- why'],
    ['claim.lua', 'return 1 -- why'],
    ['claim.lua', '/* why */'],
    ['schema.prisma', '// why'],
    ['schema.prisma', 'id Int @id/// why'],
    ['site.css', 'a {} /* why */'],
    ['plot.svg', '<svg><!-- why --></svg>'],
    ['README.md', '<!-- why -->'],
    ['README.md', '[//]: # (why)'],
    ['README.md', '   [//]: # (why)'],
    ['run.sh', '#!/bin/sh # why'],
    ['ci.yml', 'on: push # why'],
    ['run.sh', 'pnpm install;# why'],
    ['run.sh', 'pnpm test&&# why'],
    ['Dockerfile', 'RUN a &&# why'],
    ['prod.Dockerfile', '# why'],
    ['.env', '# why'],
    ['.env.example', '#! why'],
    ['.gitignore', '# why'],
    ['migration_lock.toml', 'provider = "postgresql"#why'],
    ['tsconfig.json', '{ // why\n}'],
    ['package.json', '{ "//": "why" }'],
  ])('finds the comment in %s: %s', (name, text) => {
    expect(findComments(name, text)).not.toEqual([])
  })

  it.each([
    ['run.sh', '#!/bin/sh\necho done'],
    ['README.md', '[docs]: https://example.com/#top'],
    ['package.json', '{ "name": "a" }'],
  ])('passes %s without comments: %s', (name, text) => {
    expect(findComments(name, text)).toEqual([])
  })

  it('treats every # in a file where # starts comments as one, even inside quotes', () => {
    expect(findComments('compose.yml', 'color: "#fff"')).not.toEqual([])
  })

  it('leaves TypeScript and JavaScript to ESLint', () => {
    expect(findComments('main.ts', '// why')).toEqual([])
    expect(findComments('load.mts', '// why')).toEqual([])
  })

  it('passes the license at the root, which is plain text with no comment syntax of its own', () => {
    expect(findComments('LICENSE', 'THE SOFTWARE IS PROVIDED "AS IS" # // -- /*')).toEqual([])
  })

  it('refuses a license anywhere below the root, so the exemption covers one file', () => {
    expect(findComments('apps/web/LICENSE', 'MIT License')).toEqual(['no comment rule for this file type'])
  })

  it('refuses a file type it has no rule for', () => {
    expect(findComments('redis.conf', 'appendonly yes')).toEqual(['no comment rule for this file type'])
    expect(findComments('LICENSE.txt', 'MIT License')).toEqual(['no comment rule for this file type'])
  })
})
