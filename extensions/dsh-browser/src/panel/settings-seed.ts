/**
 * Settings seed helpers.
 *
 * The settings page always starts from the persisted `dshSettings` snapshot,
 * not from a previous unsaved draft. These helpers are pure so the defaults,
 * trusted-origin normalization, and open/seed race rules are unit-testable.
 */

import type { PanelSettings } from './api.ts'
import { normalizeTrustedOrigins } from '../security/trusted-origins.ts'

/** Build the editable settings form from one stored snapshot. */
export function settingsFromStored(raw: Partial<PanelSettings> | undefined): PanelSettings {
  return {
    bridgeUrl: raw?.bridgeUrl ?? '',
    token: raw?.token ?? '',
    autoConnect: raw?.autoConnect ?? false,
    sharePageContent: raw?.sharePageContent ?? 'auto',
    trustedActionOrigins: normalizeTrustedOrigins(
      raw?.trustedActionOrigins,
      raw?.trustedActionOriginsVersion === 1,
    ),
    approvalNotifications: raw?.approvalNotifications ?? true,
    autoResumeSession: raw?.autoResumeSession ?? true,
    autoFollowActiveTab: raw?.autoFollowActiveTab ?? false,
  }
}

/** Read the currently persisted settings snapshot from extension storage. */
export async function readSettingsFromStorage(
  read: () => Promise<Record<string, unknown>> = () => chrome.storage.local.get('dshSettings'),
): Promise<PanelSettings> {
  const stored = await read()
  const raw = stored.dshSettings
  return settingsFromStored(isRecord(raw) ? raw as Partial<PanelSettings> : undefined)
}

/**
 * Whether a completed storage read may replace the form.
 * A closed page, a newer open attempt, or a user edit all win over the seed.
 */
export interface SeedApplyGate {
  open: boolean
  revision: number
  currentRevision: number
  dirty: boolean
}

export function shouldApplySeededSettings(gate: SeedApplyGate): boolean {
  return gate.open && gate.revision === gate.currentRevision && !gate.dirty
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
