import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repo } from '../src/repo.ts'
import { images } from '../src/system.ts'

describe('the lab system', () => {
  it('runs the same Postgres and Redis images as the dev stack and CI', () => {
    const compose = readFileSync(join(repo, 'docker-compose.yml'), 'utf8')
    expect([images.postgres, images.redis].filter((image) => !compose.includes(`image: ${image}\n`))).toEqual([])
  })
})
