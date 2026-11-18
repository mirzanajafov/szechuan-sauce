import type { DynamicModule } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'

export function adapterFor(trustedProxies: readonly string[] = []): FastifyAdapter {
  return new FastifyAdapter({ trustProxy: [...trustedProxies] })
}

export async function createApp(module: DynamicModule, trustedProxies: readonly string[] = []): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(module, adapterFor(trustedProxies), { abortOnError: false })
  app.enableShutdownHooks()
  return app
}

export async function serve(module: DynamicModule, port: number, trustedProxies: readonly string[] = []): Promise<void> {
  const app = await createApp(module, trustedProxies)
  await app.listen(port, '0.0.0.0')
}
