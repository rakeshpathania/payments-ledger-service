/**
 * Exponential backoff with jitter: attempt 1 waits about base, attempt 2 about 2x base,
 * and so on, capped at max. The delay is drawn from [d/2, d] so retries from many
 * failed deliveries don't arrive at the receiver in lockstep.
 */
export function backoffDelayMs(attempt: number, baseMs: number, maxMs: number, random = Math.random): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2));
}
