import type { DynamicModule, Type } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { adapterFor } from '../../src/bootstrap.ts'

export type Swap = readonly [Type, Type]

export async function overridden(root: DynamicModule, swaps: readonly Swap[], trustProxy: readonly string[] | true = []): Promise<NestFastifyApplication> {
  const builder = swaps.reduce(
    (testing, [original, mutant]) => testing.overrideProvider(original).useClass(mutant),
    Test.createTestingModule({ imports: [root] }),
  )
  const module = await builder.compile()
  return module.createNestApplication<NestFastifyApplication>(adapterFor(trustProxy), { abortOnError: false })
}
