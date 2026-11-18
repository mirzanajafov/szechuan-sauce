import type { DynamicModule } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'

export function adapterFor(trustProxy: readonly string[] | true = []): FastifyAdapter {
  return new FastifyAdapter({ trustProxy: trustProxy === true ? true : [...trustProxy] })
}

export function createApp(module: DynamicModule, trustedProxies: readonly string[] = []): Promise<NestFastifyApplication> {
  return NestFactory.create<NestFastifyApplication>(module, adapterFor(trustedProxies), { abortOnError: false })
}

export async function serve(app: NestFastifyApplication, port: number): Promise<void> {
  app.enableShutdownHooks()
  await app.listen(port, '0.0.0.0')
}
