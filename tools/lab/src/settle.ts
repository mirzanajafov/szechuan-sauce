function combined(failures: readonly unknown[]): unknown {
  return failures.length === 1 ? failures[0] : new AggregateError(failures, failures.map(String).join('\n'))
}

export async function allSucceeded(steps: readonly Promise<unknown>[]): Promise<void> {
  const failures = (await Promise.allSettled(steps)).flatMap((step): unknown[] => (step.status === 'rejected' ? [step.reason] : []))
  if (failures.length > 0) throw combined(failures)
}

export async function cleaningUp<T>(body: () => Promise<T>, cleanups: readonly (() => Promise<unknown>)[]): Promise<T> {
  const [outcome] = await Promise.allSettled([body()])
  const failures: unknown[] = outcome.status === 'rejected' ? [outcome.reason] : []
  for (const cleanup of cleanups) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (outcome.status === 'fulfilled' && failures.length === 0) return outcome.value
  throw combined(failures)
}
