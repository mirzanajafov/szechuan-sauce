import type { Type } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'

export async function serve(module: Type, port: number): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(module, new FastifyAdapter())
  app.enableShutdownHooks()
  await app.listen(port, '0.0.0.0')
}
