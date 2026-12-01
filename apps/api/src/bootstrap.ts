import { type DynamicModule, Logger } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { type ApiConfig, configWarnings, loadApiConfig } from './config.ts'
import { stampArrivals } from './received-at.ts'

export const appOptions = { abortOnError: false } as const

export function adapterFor(trustProxy: readonly string[] | true): FastifyAdapter {
  const adapter = new FastifyAdapter({ trustProxy: trustProxy === true ? true : [...trustProxy] })
  stampArrivals(adapter.getInstance())
  return adapter
}

export function createApp(module: DynamicModule, trustedProxies: readonly string[] = []): Promise<NestFastifyApplication> {
  return NestFactory.create<NestFastifyApplication>(module, adapterFor(trustedProxies), appOptions)
}

export async function serve(app: NestFastifyApplication, port: number): Promise<void> {
  app.enableShutdownHooks()
  await app.listen(port, '0.0.0.0')
}

export async function startApi(build: (config: ApiConfig) => Promise<NestFastifyApplication>): Promise<void> {
  const config = loadApiConfig(process.env)
  const logger = new Logger('ApiConfig')
  for (const warning of configWarnings(config)) logger.warn(warning)
  await serve(await build(config), config.port)
}
