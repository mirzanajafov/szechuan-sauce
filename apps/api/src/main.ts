import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { AppModule } from './app.module.ts'
import { readPort } from './config.ts'

const port = readPort(process.env, 'PORT', 3150)
const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter())
app.enableShutdownHooks()
await app.listen(port, '0.0.0.0')
