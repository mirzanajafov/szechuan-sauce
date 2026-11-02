import { setTimeout as delay } from 'node:timers/promises'

interface Polling {
  everyMs?: number
  withinMs?: number
}

export async function until(what: string, done: () => boolean | Promise<boolean>, { everyMs = 50, withinMs = 10_000 }: Polling = {}): Promise<void> {
  const deadline = Date.now() + withinMs
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`waited ${String(withinMs)} ms for ${what}`)
    await delay(everyMs)
  }
}
