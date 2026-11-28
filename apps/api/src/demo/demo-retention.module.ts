import { Module } from '@nestjs/common'
import { DemoModule } from './demo.module.ts'
import { DemoRetention } from './demo-retention.ts'

@Module({
  imports: [DemoModule],
  providers: [DemoRetention],
})
export class DemoRetentionModule {}
