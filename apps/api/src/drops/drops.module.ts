import { Module } from '@nestjs/common'
import { DropsController } from './drops.controller.ts'
import { DropsRepository } from './drops.repository.ts'

@Module({
  controllers: [DropsController],
  providers: [DropsRepository],
})
export class DropsModule {}
