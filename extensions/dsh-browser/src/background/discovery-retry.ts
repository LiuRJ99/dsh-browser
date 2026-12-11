/**
 * Backoff for automatic bridge discovery.
 *
 * With auto-connect enabled and a blank bridge address, the extension probes
 * the local DSH/MCP ports. When none answer, retries start at 5s and double to
 * a 60s ceiling so a machine without a local host does not get probed in a
 * tight loop.
 */

/** First retry delay after a failed discovery sweep. */
export const DISCOVERY_RETRY_BASE_MS = 5_000

/** Maximum retry delay. */
export const DISCOVERY_RETRY_MAX_MS = 60_000

/**
 * Delay before the next discovery sweep.
 * @param attempt - 1-based retry attempt (1 = 5s, 2 = 10s, ...).
 * @returns the delay in milliseconds, capped at {@link DISCOVERY_RETRY_MAX_MS}.
 */
export function discoveryRetryDelay(attempt: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) return DISCOVERY_RETRY_BASE_MS
  return Math.min(
    DISCOVERY_RETRY_MAX_MS,
    DISCOVERY_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 16),
  )
}
