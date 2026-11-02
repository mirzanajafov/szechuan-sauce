import { setTimeout as delay } from 'node:timers/promises'

export async function until(what: string, done: () => boolean | Promise<boolean>, everyMs = 50): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`waited 10 s for ${what}`)
    await delay(everyMs)
  }
}
