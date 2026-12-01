import { type CanActivate, Controller, Get, Injectable, Logger, Module, UseGuards } from '@nestjs/common'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { createApp } from '../src/bootstrap.ts'
import { ReceivedAt } from '../src/received-at.ts'

const guardMs = 200

@Injectable()
class SlowGuard implements CanActivate {
  async canActivate(): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, guardMs))
    return true
  }
}

@Controller()
class ArrivalController {
  @Get('arrival')
  @UseGuards(SlowGuard)
  arrival(@ReceivedAt() receivedAt: number): { receivedAt: number; handledAt: number } {
    return { receivedAt, handledAt: Date.now() }
  }
}

@Module({ controllers: [ArrivalController], providers: [SlowGuard] })
class ArrivalModule {}

beforeAll(() => {
  Logger.overrideLogger(false)
})

describe("a request's arrival", () => {
  it('is when the app received it, before a slow guard let it through to the handler', async () => {
    const app = await createApp({ module: ArrivalModule })
    await app.init()
    await app.getHttpAdapter().getInstance().ready()
    onTestFinished(() => app.close())
    const sentAt = Date.now()

    const { receivedAt, handledAt } = (await app.inject({ method: 'GET', url: '/arrival' })).json<{ receivedAt: number; handledAt: number }>()

    expect(receivedAt).toBeGreaterThanOrEqual(sentAt)
    expect(handledAt - receivedAt).toBeGreaterThan(guardMs / 2)
  })
})
