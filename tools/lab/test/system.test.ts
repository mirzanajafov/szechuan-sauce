import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type Host, laptop } from '../src/host.ts'
import { repo } from '../src/repo.ts'
import { vmSamplerCommand } from '../src/samplers.ts'
import { clientCommand, defaultDatabase, images, labVmSampler, startApis, startPostgres, startRedis, startWorkers } from '../src/system.ts'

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

function logDriver(args: readonly string[]): string | undefined {
  const image = args.findIndex((arg) => Object.values<string>(images).includes(arg))
  if (image === -1) throw new Error(`no lab image in: ${args.join(' ')}`)
  const flag = args.slice(0, image).indexOf('--log-driver')
  return flag === -1 ? undefined : args[flag + 1]
}

describe('the lab system', () => {
  it('runs the same Postgres and Redis images as the dev stack and CI', () => {
    const compose = readFileSync(join(repo, 'docker-compose.yml'), 'utf8')
    expect([images.postgres, images.redis].filter((image) => !compose.includes(`image: ${image}\n`))).toEqual([])
  })

  it('keeps no Docker log of what the clients and the VM sampler print, which dockerd would write outside the lab', () => {
    expect(logDriver(clientCommand(laptop, '12', images.loadgen, ['node']))).toBe('none')
    expect(logDriver(vmSamplerCommand(labVmSampler, 5))).toBe('none')
  })

  it('keeps the logs of Postgres, Redis, the APIs and the workers', async () => {
    const host = recordingHost()
    await startPostgres(host)
    await startRedis(host)
    await startApis(host, 2, defaultDatabase)
    await startWorkers(host, 2, defaultDatabase)
    expect(host.started).toHaveLength(6)
    expect(host.started.map(logDriver)).not.toContain('none')
  })
})
