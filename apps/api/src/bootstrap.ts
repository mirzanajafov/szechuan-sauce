import type { DynamicModule } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'

export async function createApp(module: DynamicModule): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(module, new FastifyAdapter(), { abortOnError: false })
  app.enableShutdownHooks()
  return app
}

export async function serve(module: DynamicModule, port: number): Promise<void> {
  const app = await createApp(module)
  await app.listen(port, '0.0.0.0')
}
