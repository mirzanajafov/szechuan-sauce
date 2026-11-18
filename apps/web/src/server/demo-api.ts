import type { DemoStartAnswer } from '@szechuan/contracts'
import { currentOf, type DemoChoice, type DemoView, startAnswerOf } from '../demo-view.ts'
import type { ApiClient } from './api-client.ts'

const unavailable: DemoView = { state: 'unavailable' }

export async function readView(api: ApiClient): Promise<DemoView> {
  try {
    const { status, body } = await api.send('GET', '/demo/drops/current')
    if (status === 404) return { state: 'none' }
    if (status !== 200) return unavailable
    const current = currentOf(body)
    if (current) return { state: 'drop', current }
    console.error(`the API's current demo drop is not one the web app can read: ${JSON.stringify(body)}`)
  } catch (error) {
    console.error('reading the current demo drop failed', error)
  }
  return unavailable
}

export async function startDemoDrop(api: ApiClient, address: string | undefined, choice: DemoChoice): Promise<DemoStartAnswer> {
  const { status, body } = await api.send('POST', '/demo/drops', { address, body: choice })
  const answer = startAnswerOf(body)
  if (!answer) throw new Error(`the API answered a demo start with ${String(status)} ${JSON.stringify(body)}`)
  return answer
}
