function combined(failures: readonly unknown[]): unknown {
  return failures.length === 1 ? failures[0] : new AggregateError(failures, failures.map(String).join('\n'))
}

export async function allSucceeded(steps: readonly Promise<unknown>[]): Promise<void> {
  const failures = (await Promise.allSettled(steps)).flatMap((step): unknown[] => (step.status === 'rejected' ? [step.reason] : []))
  if (failures.length > 0) throw combined(failures)
}

function described(error: unknown): string {
  if (error instanceof AggregateError) return error.errors.map(described).join('\n')
  return error instanceof Error && error.cause !== undefined ? `${String(error)}, because ${described(error.cause)}` : String(error)
}

export async function cleaningUp<T>(body: () => Promise<T>, cleanups: readonly ((stoppedBy: string | undefined) => Promise<unknown>)[]): Promise<T> {
  const failures: unknown[] = []
  let outcome: { value: T } | undefined
  try {
    outcome = { value: await body() }
  } catch (error) {
    failures.push(error)
  }
  const stoppedBy = outcome ? undefined : described(failures[0])
  for (const cleanup of cleanups) {
    try {
      await cleanup(stoppedBy)
    } catch (error) {
      failures.push(error)
    }
  }
  if (outcome && failures.length === 0) return outcome.value
  throw combined(failures)
}
