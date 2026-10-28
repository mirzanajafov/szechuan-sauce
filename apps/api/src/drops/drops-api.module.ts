import { Module } from '@nestjs/common'
import { DropsController } from './drops.controller.ts'
import { DropsModule } from './drops.module.ts'

@Module({
  imports: [DropsModule],
  controllers: [DropsController],
})
export class DropsApiModule {}
