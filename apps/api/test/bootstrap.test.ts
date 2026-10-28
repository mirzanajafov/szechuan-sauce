import { Injectable, Logger, Module } from '@nestjs/common'
import { beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/bootstrap.ts'

@Injectable()
class Unprovided {}

@Injectable()
class NeedsUnprovided {
  constructor(readonly unprovided: Unprovided) {}
}

@Module({ providers: [NeedsUnprovided] })
class BrokenModule {}

describe('starting the app', () => {
  beforeAll(() => {
    Logger.overrideLogger(false)
  })

  it('rejects a module whose dependencies cannot be resolved instead of aborting the process', async () => {
    await expect(createApp({ module: BrokenModule })).rejects.toThrow(/NeedsUnprovided/)
  })
})
