import { Module } from '@nestjs/common'
import { DropConfigs } from './drop-configs.ts'
import { DropsRepository } from './drops.repository.ts'

@Module({
  providers: [DropsRepository, DropConfigs],
  exports: [DropsRepository, DropConfigs],
})
export class DropsModule {}
