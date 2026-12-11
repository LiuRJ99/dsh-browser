// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { parseBridgeFrame } from '@yuxianglin/dsh-bridge-browser/src/protocol.ts'
import {
  gatewayEnabled,
  isHostUnavailable,
  noteGatewayUnavailable,
  shouldInitializeSession,
} from '../src/panel/standalone-mode.ts'

const CAPS = { textOnly: true as const, snapshotMaxChars: 32_000, maxInteractiveItems: 60 }

describe('standalone host detection', () => {
  it('treats a missing gateway cap as a DSH gateway', () => {
    expect(gatewayEnabled(null)).toBe(true)
    expect(gatewayEnabled(CAPS)).toBe(true)
    expect(gatewayEnabled({ ...CAPS, gateway: true })).toBe(true)
    expect(gatewayEnabled({ ...CAPS, gateway: false })).toBe(false)
  })

  it('parses hello.ok caps with and without the optional gateway field', () => {
    const legacy = parseBridgeFrame(JSON.stringify({ t: 'hello.ok', caps: CAPS }))
    expect(legacy).toEqual({ t: 'hello.ok', caps: CAPS })

    const standalone = parseBridgeFrame(JSON.stringify({
      t: 'hello.ok',
      caps: { ...CAPS, gateway: false },
    }))
    expect(standalone).toEqual({ t: 'hello.ok', caps: { ...CAPS, gateway: false } })
  })

  it('skips session initialization in standalone mode', () => {
    const ready = {
      connected: true,
      settingsReady: true,
      resumeHintReady: true,
      hasSession: false,
      initializing: false,
      standalone: false,
    }
    expect(shouldInitializeSession(ready)).toBe(true)
    expect(shouldInitializeSession({ ...ready, standalone: true })).toBe(false)
    expect(shouldInitializeSession({ ...ready, initializing: true })).toBe(false)
    expect(shouldInitializeSession({ ...ready, connected: false })).toBe(false)
    expect(shouldInitializeSession({ ...ready, settingsReady: false })).toBe(false)
    expect(shouldInitializeSession({ ...ready, resumeHintReady: false })).toBe(false)
    expect(shouldInitializeSession({ ...ready, hasSession: true })).toBe(false)
  })

  it('recognizes host-unavailable and only enters standalone mode once', () => {
    const error = Object.assign(new Error('no gateway'), { code: 'host-unavailable' })
    expect(isHostUnavailable(error)).toBe(true)
    expect(isHostUnavailable(new Error('other'))).toBe(false)
    expect(isHostUnavailable(null)).toBe(false)

    expect(noteGatewayUnavailable(false, error)).toBe(true)
    // Once standalone, a later host-unavailable (or any other error) keeps the
    // state true; the panel's initialization effect stays disabled.
    expect(noteGatewayUnavailable(true, error)).toBe(true)
    expect(noteGatewayUnavailable(true, new Error('other'))).toBe(true)
    expect(noteGatewayUnavailable(false, new Error('other'))).toBe(false)
    expect(shouldInitializeSession({
      connected: true,
      settingsReady: true,
      resumeHintReady: true,
      hasSession: false,
      initializing: false,
      standalone: noteGatewayUnavailable(false, error),
    })).toBe(false)
  })
})
