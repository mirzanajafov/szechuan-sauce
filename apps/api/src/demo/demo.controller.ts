import { BadRequestException, Body, Controller, Get, NotFoundException, Post, Res } from '@nestjs/common'
import type { DemoCurrent, DemoStartAnswer } from '@szechuan/contracts'
import type { FastifyReply } from 'fastify'
import { retryAfterOf } from '../busy.ts'
import { ClientAddress } from '../client-address.ts'
import { isApproach } from '../drops/drop-status.ts'
import type { DemoChoice } from './demo-drops.repository.ts'
import { DemoService } from './demo.service.ts'

const startStatusOf: Record<DemoStartAnswer['outcome'], number> = {
  started: 201,
  running: 409,
  cooling_down: 429,
  rate_limited: 429,
  busy: 503,
}

function choiceOf(body: unknown): DemoChoice {
  if (typeof body !== 'object' || body === null || !('approach' in body) || !isApproach(body.approach) || !('room' in body) || typeof body.room !== 'boolean')
    throw new BadRequestException('a demo drop needs an approach (naive, update, for_update, optimistic, redis or queue) and room as true or false')
  return { approach: body.approach, room: body.room }
}

@Controller('demo/drops')
export class DemoController {
  constructor(private readonly demo: DemoService) {}

  @Post()
  async start(@Body() body: unknown, @ClientAddress() address: string, @Res({ passthrough: true }) reply: FastifyReply): Promise<DemoStartAnswer> {
    const answer = await this.demo.start(choiceOf(body), address)
    reply.status(startStatusOf[answer.outcome])
    if ('retryAfterMs' in answer) reply.header('retry-after', retryAfterOf(answer.retryAfterMs))
    return answer
  }

  @Get('current')
  async current(): Promise<DemoCurrent> {
    const current = await this.demo.current()
    if (!current) throw new NotFoundException('no demo drop has started yet')
    return current
  }
}
