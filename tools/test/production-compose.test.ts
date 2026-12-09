import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const production = readFileSync(new URL('../../docker-compose.prod.yml', import.meta.url), 'utf8')
const redisService = /^ {2}redis:\n(?<settings>(?: {4}.*\n)+)/m.exec(production)?.groups?.settings ?? ''

describe('the production compose file', () => {
  it("runs Redis with nothing on disk and its data directory in memory, since the limits' keys name visitors' addresses", () => {
    expect(redisService.split('\n')).toEqual(
      expect.arrayContaining([
        '    command: ["redis-server", "--appendonly", "no", "--save", "", "--maxmemory", "40mb", "--maxmemory-policy", "noeviction"]',
        '    volumes: !reset []',
        '    tmpfs: /data',
      ]),
    )
  })
})
