import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Host } from '../src/host.ts'
import { repo } from '../src/repo.ts'
import { clientCommand, defaultDatabase, images, startApis, startPostgres, startRedis, startWorkers } from '../src/system.ts'

function recordingHost(): Host & { started: string[][] } {
  const started: string[][] = []
  return {
    local: true,
    started,
    docker: (args) => {
      if (args[0] === 'run') started.push([...args])
      return Promise.resolve('')
    },
  }
}

describe('the lab system', () => {
  it('runs the same Postgres and Redis images as the dev stack and CI', () => {
    const compose = readFileSync(join(repo, 'docker-compose.yml'), 'utf8')
    expect([images.postgres, images.redis].filter((image) => !compose.includes(`image: ${image}\n`))).toEqual([])
  })

  it("keeps no Docker log of a client's output, which dockerd would write outside the lab", () => {
    expect(clientCommand(recordingHost(), '12', images.loadgen, ['node']).join(' ')).toContain('--log-driver none')
  })

  it('keeps the logs of Postgres, Redis, the APIs and the workers', async () => {
    const host = recordingHost()
    await startPostgres(host)
    await startRedis(host)
    await startApis(host, 2, defaultDatabase)
    await startWorkers(host, 2, defaultDatabase)
    expect(host.started).toHaveLength(6)
    expect(host.started.filter((args) => args.includes('--log-driver'))).toEqual([])
  })
})
