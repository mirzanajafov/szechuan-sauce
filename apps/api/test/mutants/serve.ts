import { Logger } from '@nestjs/common'
import { AppModule } from '../../src/app.module.ts'
import { serve } from '../../src/bootstrap.ts'
import { configWarnings, loadApiConfig } from '../../src/config.ts'
import { overridden } from '../support/overridden.ts'
import { botMutantsFrom } from './bots.ts'

const config = loadApiConfig(process.env)
const { swaps, trustsEveryHop } = botMutantsFrom(process.env.MUTANTS)
const logger = new Logger('ApiConfig')
for (const warning of configWarnings(config)) logger.warn(warning)
logger.warn(`serving the mutants ${String(process.env.MUTANTS)}, never a measured run`)
await serve(await overridden(AppModule.register(config), swaps, trustsEveryHop || config.trustedProxies), config.port)
