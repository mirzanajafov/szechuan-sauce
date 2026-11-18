'use server'

import type { DemoStartAnswer } from '@szechuan/contracts'
import { headers } from 'next/headers'
import { choiceOf } from '../demo-view.ts'
import { apiClient } from '../server/api-client.ts'
import { startDemoDrop } from '../server/demo-api.ts'
import { visitorAddress } from '../server/visitor-address.ts'

export async function startDrop(value: unknown): Promise<DemoStartAnswer> {
  const choice = choiceOf(value)
  if (!choice) throw new Error('a demo drop needs one of the six approaches and the room on or off')
  return startDemoDrop(apiClient(), visitorAddress(await headers()), choice)
}
