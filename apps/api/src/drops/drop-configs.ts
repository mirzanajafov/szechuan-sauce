import { Injectable } from '@nestjs/common'
import { type DropConfig, DropsRepository } from './drops.repository.ts'

export interface ConfiguredDrop extends DropConfig {
  id: number
  createdAt: Date
}

@Injectable()
export class DropConfigs {
  private readonly configs = new Map<number, Promise<ConfiguredDrop | undefined>>()

  constructor(private readonly drops: DropsRepository) {}

  find(id: number): Promise<ConfiguredDrop | undefined> {
    const cached = this.configs.get(id)
    if (cached) return cached
    const lookup = this.drops.find(id)
    this.configs.set(id, lookup)
    lookup.then(
      (drop) => {
        if (!drop) this.configs.delete(id)
      },
      () => this.configs.delete(id),
    )
    return lookup
  }
}
