import type { DynamicModule, NestApplicationOptions, Type } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { adapterFor, appOptions } from '../../src/bootstrap.ts'

export type Swap = readonly [Type, Type]

interface Served {
  trustProxy?: readonly string[] | true
  logger?: NestApplicationOptions['logger']
}

export async function overridden(root: DynamicModule, swaps: readonly Swap[], { trustProxy = [], logger }: Served = {}): Promise<NestFastifyApplication> {
  const builder = swaps.reduce(
    (testing, [original, mutant]) => testing.overrideProvider(original).useClass(mutant),
    Test.createTestingModule({ imports: [root] }),
  )
  const module = await builder.compile()
  return module.createNestApplication<NestFastifyApplication>(adapterFor(trustProxy), { ...appOptions, ...(logger !== undefined && { logger }) })
}
