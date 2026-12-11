// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  DISCOVERY_RETRY_BASE_MS,
  DISCOVERY_RETRY_MAX_MS,
  discoveryRetryDelay,
} from '../src/background/discovery-retry.ts'

describe('automatic discovery backoff', () => {
  it('starts at five seconds', () => {
    expect(DISCOVERY_RETRY_BASE_MS).toBe(5_000)
    expect(discoveryRetryDelay(1)).toBe(5_000)
  })

  it('doubles per attempt and caps at sixty seconds', () => {
    expect(discoveryRetryDelay(2)).toBe(10_000)
    expect(discoveryRetryDelay(3)).toBe(20_000)
    expect(discoveryRetryDelay(4)).toBe(40_000)
    expect(discoveryRetryDelay(5)).toBe(60_000)
    expect(discoveryRetryDelay(6)).toBe(60_000)
    expect(discoveryRetryDelay(50)).toBe(DISCOVERY_RETRY_MAX_MS)
  })

  it('falls back to the base delay for invalid attempts', () => {
    expect(discoveryRetryDelay(0)).toBe(5_000)
    expect(discoveryRetryDelay(-1)).toBe(5_000)
    expect(discoveryRetryDelay(1.5)).toBe(5_000)
  })
})
