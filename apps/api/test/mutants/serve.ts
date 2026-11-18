import { ConsoleLogger, Logger } from '@nestjs/common'
import { AppModule } from '../../src/app.module.ts'
import { startApi } from '../../src/bootstrap.ts'
import { overridden } from '../support/overridden.ts'
import { botMutantsFrom } from './bots.ts'

const { swaps, trustsEveryHop } = botMutantsFrom(process.env.MUTANTS)

await startApi((config) => {
  new Logger('ApiConfig').warn(`serving the mutants ${String(process.env.MUTANTS)}, never a measured run`)
  return overridden(AppModule.register(config), swaps, { trustProxy: trustsEveryHop || config.trustedProxies, logger: new ConsoleLogger() })
})
