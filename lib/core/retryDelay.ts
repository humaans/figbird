const MAX_RETRY_DELAY = 30_000

export function defaultRetryDelay(attempt: number): number {
  return Math.min(1000 * 2 ** (attempt - 1), MAX_RETRY_DELAY)
}

/**
 * The delay before retry `attempt`: a configured number or hook result, falling back to
 * exponential backoff when none is configured or the hook throws or returns a non-finite
 * value, so application timing code never replaces the original failure.
 */
export function computeRetryDelay<TArgs extends unknown[]>(
  configured: number | ((attempt: number, ...args: TArgs) => number) | undefined,
  attempt: number,
  ...args: TArgs
): number {
  const backoff = defaultRetryDelay(attempt)
  if (configured === undefined) return backoff
  try {
    const value = typeof configured === 'number' ? configured : configured(attempt, ...args)
    return Number.isFinite(value) ? Math.max(0, value) : backoff
  } catch {
    return backoff
  }
}
