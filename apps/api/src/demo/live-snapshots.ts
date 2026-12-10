import { Injectable } from '@nestjs/common'
import { type CrowdVerdict, crowdOf, crowdVerdictOf, type DemoCrowd, type DemoLive, demoKeptForSeconds, demoKeys, liveOf } from '@szechuan/contracts'
import { Redis } from 'ioredis'

export interface DemoReadings {
  live: DemoLive | null
  verdict: CrowdVerdict | null
  crowd: DemoCrowd | null
}

@Injectable()
export class LiveSnapshots {
  constructor(private readonly redis: Redis) {}

  async save(live: DemoLive): Promise<void> {
    await this.redis.set(demoKeys(live.dropId).live, JSON.stringify(live), 'EX', demoKeptForSeconds)
  }

  async live(dropId: number): Promise<DemoLive | null> {
    const key = demoKeys(dropId).live
    return liveFrom(dropId, key, await this.redis.get(key))
  }

  async read(dropId: number): Promise<DemoReadings> {
    const keys = demoKeys(dropId)
    const [live, verdict, crowd] = await this.redis.mget(keys.live, keys.verdict, keys.crowd)
    return {
      live: liveFrom(dropId, keys.live, live),
      verdict: verdict == null ? null : parsed(keys.verdict, verdict, crowdVerdictOf),
      crowd: crowd == null ? null : parsed(keys.crowd, crowd, crowdOf),
    }
  }
}

function liveFrom(dropId: number, key: string, stored: string | null | undefined): DemoLive | null {
  if (stored == null) return null
  return parsed(key, stored, (value) => {
    const live = liveOf(value)
    return live?.dropId === dropId ? live : undefined
  })
}

function parsed<T>(key: string, text: string, read: (value: unknown) => T | undefined): T {
  const value = read(JSON.parse(text))
  if (value === undefined) throw new Error(`${key} holds ${text}, which is not what the demo writes there`)
  return value
}
