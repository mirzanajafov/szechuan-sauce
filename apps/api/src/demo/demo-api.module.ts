import { type DynamicModule, Module } from '@nestjs/common'
import type { DemoConfig } from '../config.ts'
import { DemoController } from './demo.controller.ts'
import { DemoModule } from './demo.module.ts'
import { DEMO_ADMISSION_RATE, DemoService } from './demo.service.ts'

@Module({})
export class DemoApiModule {
  static register(config: DemoConfig): DynamicModule {
    return {
      module: DemoApiModule,
      imports: [DemoModule],
      controllers: [DemoController],
      providers: [DemoService, { provide: DEMO_ADMISSION_RATE, useValue: config.admissionRate }],
    }
  }
}
