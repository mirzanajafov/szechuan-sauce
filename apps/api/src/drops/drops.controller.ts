import { Controller, Get, NotFoundException, Param, ParseIntPipe } from '@nestjs/common'
import { type Drop, DropsRepository } from './drops.repository.ts'

@Controller('drops')
export class DropsController {
  constructor(private readonly drops: DropsRepository) {}

  @Get(':id')
  async find(@Param('id', ParseIntPipe) id: number): Promise<Drop> {
    const drop = await this.drops.find(id)
    if (!drop) throw new NotFoundException(`drop ${String(id)} does not exist`)
    return drop
  }
}
