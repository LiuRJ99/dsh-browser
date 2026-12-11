// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  readSettingsFromStorage,
  settingsFromStored,
  shouldApplySeededSettings,
} from '../src/panel/settings-seed.ts'

const DEFAULTS = {
  bridgeUrl: '',
  token: '',
  autoConnect: false,
  sharePageContent: 'auto',
  trustedActionOrigins: [],
  approvalNotifications: true,
  autoResumeSession: true,
  autoFollowActiveTab: false,
}

describe('settings seed', () => {
  it('uses the same defaults as a fresh install', () => {
    expect(settingsFromStored(undefined)).toEqual(DEFAULTS)
  })

  it('preserves persisted values', () => {
    expect(settingsFromStored({
      bridgeUrl: 'ws://127.0.0.1:43190/ext/bridge',
      token: 'secret',
      autoConnect: false,
      sharePageContent: 'ask',
      trustedActionOrigins: ['https://example.com'],
      trustedActionOriginsVersion: 1,
      approvalNotifications: false,
      autoResumeSession: false,
      autoFollowActiveTab: true,
    })).toEqual({
      bridgeUrl: 'ws://127.0.0.1:43190/ext/bridge',
      token: 'secret',
      autoConnect: false,
      sharePageContent: 'ask',
      trustedActionOrigins: ['https://example.com'],
      approvalNotifications: false,
      autoResumeSession: false,
      autoFollowActiveTab: true,
    })
  })

  it('normalizes trusted origins and applies the legacy global-trust migration', () => {
    expect(settingsFromStored({
      trustedActionOrigins: ['https://example.com/', 'example.org', 'not a url'],
    }).trustedActionOrigins).toEqual(['https://example.com', 'https://example.org'])

    // Legacy settings (version marker absent) drop an explicit global '*' entry.
    expect(settingsFromStored({
      trustedActionOrigins: ['*', 'https://example.com'],
    }).trustedActionOrigins).toEqual(['https://example.com'])

    // The current marker keeps an explicit global '*' entry.
    expect(settingsFromStored({
      trustedActionOrigins: ['*', 'https://example.com'],
      trustedActionOriginsVersion: 1,
    }).trustedActionOrigins).toEqual(['*', 'https://example.com'])
  })

  it('reads the persisted snapshot through an injectable storage getter', async () => {
    const settings = await readSettingsFromStorage(async () => ({
      dshSettings: {
        bridgeUrl: 'ws://127.0.0.1:43190/ext/bridge',
        autoConnect: false,
      },
    }))
    expect(settings.bridgeUrl).toBe('ws://127.0.0.1:43190/ext/bridge')
    expect(settings.autoConnect).toBe(false)
    expect(settings.token).toBe('')
  })

  it('falls back to defaults when the stored key is missing', async () => {
    await expect(readSettingsFromStorage(async () => ({}))).resolves.toEqual(DEFAULTS)
  })

  it('propagates storage failures to the caller', async () => {
    await expect(readSettingsFromStorage(async () => {
      throw new Error('storage unavailable')
    })).rejects.toThrow('storage unavailable')
  })

  it('only applies a completed read when still open, current, and untouched', () => {
    const base = { open: true, revision: 3, currentRevision: 3, dirty: false }
    expect(shouldApplySeededSettings(base)).toBe(true)
    expect(shouldApplySeededSettings({ ...base, open: false })).toBe(false)
    expect(shouldApplySeededSettings({ ...base, revision: 2 })).toBe(false)
    expect(shouldApplySeededSettings({ ...base, dirty: true })).toBe(false)
  })
})
