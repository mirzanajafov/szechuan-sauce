import { Controller, Get, Logger, Module } from '@nestjs/common'
import { beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/bootstrap.ts'
import { ClientAddress } from '../src/client-address.ts'
import { overridden } from './support/overridden.ts'

@Controller()
class AddressController {
  @Get('address')
  address(@ClientAddress() address: string): { address: string } {
    return { address }
  }
}

@Module({ controllers: [AddressController] })
class AddressModule {}

beforeAll(() => {
  Logger.overrideLogger(false)
})

const edge = '10.77.0.21'
const client = '198.18.0.7'
const forged = '6.6.6.6'

async function addressSeen(trustedProxies: string[] | true, remoteAddress: string, forwardedFor?: string): Promise<string> {
  const app =
    trustedProxies === true ? await overridden({ module: AddressModule }, [], { trustProxy: true }) : await createApp({ module: AddressModule }, trustedProxies)
  await app.init()
  await app.getHttpAdapter().getInstance().ready()
  try {
    const response = await app.inject({ method: 'GET', url: '/address', remoteAddress, headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {} })
    return response.json<{ address: string }>().address
  } finally {
    await app.close()
  }
}

describe("a request's address", () => {
  it('is the entry the trusted proxy appended on the right, whatever the client forged on the left', async () => {
    expect(await addressSeen(['10.77.0.0/24'], edge, `${forged}, ${client}`)).toBe(client)
  })

  it("is the socket's own when the request didn't come through a trusted proxy, so a client can't name its address", async () => {
    expect(await addressSeen(['10.77.0.0/24'], client, `${forged}, 198.18.0.8`)).toBe(client)
    expect(await addressSeen([], edge, `${forged}, ${client}`)).toBe(edge)
  })

  it("is the client's own leftmost forgery when the adapter trusts every hop, the setting the bot mutant M12 runs with", async () => {
    expect(await addressSeen(true, edge, `${forged}, ${client}`)).toBe(forged)
  })

  it("is the trusted proxy's own when it forwarded nothing", async () => {
    expect(await addressSeen(['10.77.0.0/24'], edge)).toBe(edge)
  })
})
