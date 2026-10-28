import { Injectable } from '@nestjs/common'
import { type DropConfig, DropsRepository } from './drops.repository.ts'

export interface ConfiguredDrop extends DropConfig {
  id: number
}

@Injectable()
export class DropConfigs {
  private readonly configs = new Map<number, ConfiguredDrop>()

  constructor(private readonly drops: DropsRepository) {}

  async find(id: number): Promise<ConfiguredDrop | undefined> {
    const cached = this.configs.get(id)
    if (cached) return cached
    const drop = await this.drops.find(id)
    if (drop) this.configs.set(id, drop)
    return drop
  }
}
