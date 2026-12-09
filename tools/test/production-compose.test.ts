import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const production = readFileSync(new URL('../../docker-compose.prod.yml', import.meta.url), 'utf8')

describe('the production compose file', () => {
  it("runs Redis with nothing on disk, since the limits' keys name visitors' addresses", () => {
    expect(production).toContain('command: ["redis-server", "--appendonly", "no", "--save", "", ')
  })
})
