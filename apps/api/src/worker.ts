import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { readPort } from './config.ts'
import { WorkerModule } from './worker.module.ts'

const port = readPort(process.env, 'WORKER_PORT', 3151)
const worker = await NestFactory.create<NestFastifyApplication>(WorkerModule, new FastifyAdapter())
worker.enableShutdownHooks()
await worker.listen(port, '0.0.0.0')
