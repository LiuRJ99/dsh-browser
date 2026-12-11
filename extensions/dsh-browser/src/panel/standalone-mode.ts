/**
 * Standalone-host detection for the side panel.
 *
 * The DSH bridge omits `gateway`; old standalone hosts also omit it and answer
 * the first session RPC with `host-unavailable`. The panel treats both as DSH
 * until the RPC proves otherwise, then falls back to approval/settings mode
 * once and never retries session initialization for that connection.
 */

import type { BridgeCaps } from '@yuxianglin/dsh-bridge-browser/src/protocol.ts'

/** Caps with the optional standalone-host capability. */
export interface GatewayBridgeCaps extends BridgeCaps {
  gateway?: boolean
}

/**
 * Whether the host provides DSH Gateway/session RPCs.
 * @param caps - negotiated caps; null means not connected yet.
 * @returns false only when the host explicitly declares `gateway: false`.
 */
export function gatewayEnabled(caps: GatewayBridgeCaps | null): boolean {
  return caps === null || caps.gateway !== false
}

/** Whether an RPC failure means the host has no DSH gateway. */
export function isHostUnavailable(cause: unknown): boolean {
  return typeof cause === 'object'
    && cause !== null
    && (cause as { code?: unknown }).code === 'host-unavailable'
}

/**
 * Idempotent fallback state: once standalone, later host-unavailable errors
 * cannot trigger another transition or another initialization attempt.
 */
export function noteGatewayUnavailable(current: boolean, cause: unknown): boolean {
  return current || isHostUnavailable(cause)
}

/** Inputs that decide whether the panel may start DSH session initialization. */
export interface SessionInitGate {
  connected: boolean
  settingsReady: boolean
  resumeHintReady: boolean
  hasSession: boolean
  initializing: boolean
  standalone: boolean
}

/**
 * Whether this connection should initialize a DSH session.
 * Standalone mode returns false, so the panel never sends `session.*`.
 */
export function shouldInitializeSession(gate: SessionInitGate): boolean {
  return !gate.standalone
    && !gate.initializing
    && gate.connected
    && gate.settingsReady
    && gate.resumeHintReady
    && !gate.hasSession
}
