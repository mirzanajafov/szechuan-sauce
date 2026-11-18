import { Injectable, Logger, type LoggerService, Module, type OnModuleInit } from '@nestjs/common'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { overridden } from './support/overridden.ts'

@Injectable()
class FailsOpen implements OnModuleInit {
  onModuleInit(): void {
    new Logger('RateLimits').warn('the purchase limits failed open')
  }
}

@Module({ providers: [FailsOpen] })
class FailsOpenModule {}

describe('an app built with providers overridden', () => {
  it('logs through the logger it is given, so a warning in a mutant smoke reaches the log rather than the testing logger', async () => {
    const warn = vi.fn()
    const logger: LoggerService = { log: vi.fn(), error: vi.fn(), warn }
    const app = await overridden({ module: FailsOpenModule }, [], { logger })
    onTestFinished(() => app.close())

    await app.init()

    expect(warn).toHaveBeenCalledWith('the purchase limits failed open', 'RateLimits')
  })

  it('logs nothing when told so, the way a db test silences Nest, rather than falling back to the testing logger', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    onTestFinished(() => {
      error.mockRestore()
      output.mockRestore()
    })
    const app = await overridden({ module: FailsOpenModule }, [], { logger: false })
    onTestFinished(() => app.close())

    await app.init()
    new Logger('RedisModule').error('the Redis connection failed')

    expect([...error.mock.calls, ...output.mock.calls].some(([text]) => String(text).includes('failed'))).toBe(false)
  })
})
