/**
 * Background service worker entry: owns the bridge connection, the gateway
 * RPC client, controlled-tab tool dispatch, and the panel port service.
 *
 * MV3 survival: after the user opens the panel, its port plus a half-minute
 * `alarms` keepalive re-arm the reconnect loop. Merely loading the extension
 * never probes or claims the single-connection bridge.
 *
 * Panel port protocol (chrome.runtime.connect, name "dsh-panel"):
 *   panel → bg: { type: 'rpc', id, method, payload }
 *   panel → bg: { type: 'respond', id, rpcId, result }
 *   panel → bg: { type: 'settings', settings: Partial<Settings> }
 *   panel → bg: { type: 'session.active', sessionId }
 *   panel → bg: { type: 'approval.response', id, decision }
 *   panel → bg: { type: 'tab-affinity.response', revision, decision, sessionId }
 *   panel → bg: { type: 'tab-affinity.rebind', id }
 *   panel → bg: { type: 'panel.window', windowId }
 *   panel → bg: { type: 'selection.clear', selection? }
 *   panel → bg: { type: 'request-status' }
 *   bg → panel: { type: 'rpc.result', id, ok, result? | error? }
 *   bg → panel: { type: 'respond.result', id, ok, result? | error? }
 *   bg → panel: { type: 'status', state: BridgeState, caps? }
 *   bg → panel: { type: 'event', frame: ServerFrame }
 *   bg → panel: { type: 'approval.request', request }
 *   bg → panel: { type: 'approval.resolved', id }
 *   bg → panel: { type: 'session.resume-hint', sessionId }
 *   bg → panel: { type: 'selection', selection }
 *   bg → panel: { type: 'tab-affinity', state }
 *   bg → panel: { type: 'tab-affinity.rebind.result', id, ok, error? }
 *
 * @module
 */

import {
  BRIDGE_INJECT_BROWSER_SNAPSHOT_METHOD,
  BRIDGE_SESSION_PURGE_METHOD,
  isRespondResult,
  type BridgeCaps,
  type RespondResult,
} from '@yuxianglin/dsh-bridge-browser/src/protocol.ts'
import type { ServerFrame } from '@yuxianglin/dsh-bridge-browser/src/protocol.ts'
import { BRIDGE_CONFIG_PATH, BRIDGE_PATH } from '@yuxianglin/dsh-bridge-browser/src/protocol.ts'
import { bindOpenedTabAffinity } from './open-tab-binding.ts'
import { SessionTabGroups } from './session-tab-groups.ts'
import { BridgeClient, type BridgeState } from './bridge.ts'
import { discoveryRetryDelay } from './discovery-retry.ts'
import { BridgeRpcError, createRpc } from './rpc.ts'
import {
  dispatchOpenTab,
  dispatchToolCall,
  isTabManagementTool,
  resetTabSnapshot,
  type TabManagementContext,
  type ToolAnswer,
  type ToolCall,
} from './tools.ts'
import {
  isApprovalDecision,
  type AdvancedBrowserPermission,
  type ApprovalAuthorization,
  type ApprovalPrompt,
  type ApprovalRequest,
} from '../security/approval.ts'
import { getUiLocale } from '../i18n.ts'
import { InteractionResponseRouter } from './responses.ts'
import {
  actionCoveredByTrustedOrigins,
  normalizeTrustedOrigins,
} from '../security/trusted-origins.ts'
import { TransientEventCache } from './transient-events.ts'
import {
  TabAffinityController,
  isTabAffinityDecision,
  type AffinityTab,
  type TabAffinityDecision,
} from './tab-affinity.ts'
import { FocusedWindowTracker } from './focused-window.ts'
import { SelectionTracker, type SelectionSource } from './selection.ts'
import { parsePageSelection, parseSelectionCapture } from '../selection.ts'
import { ApprovalCoordinator, type ApprovalRequestResult } from './approval-coordinator.ts'
import {
  RECENT_SESSION_STORAGE_KEY,
  RecentSessionTracker,
  sessionIdFromFrame,
  sessionTitleFromFrame,
} from './session-continuity.ts'

const TRUSTED_ORIGINS_VERSION = 1 as const

/** User settings persisted in chrome.storage.local. */
export interface Settings {
  bridgeUrl: string
  token: string
  /**
   * Keep the bridge connected even when no side panel is open. Defaults to off;
   * when enabled, a blank bridgeUrl participates in zero-config discovery.
   */
  autoConnect: boolean
  sharePageContent: 'ask' | 'auto' | 'off'
  /** Origins whose state-changing actions may run without another prompt. */
  trustedActionOrigins: string[]
  /** Internal marker distinguishing post-fix settings from legacy implicit-global settings. */
  trustedActionOriginsVersion?: 1
  /** Show an OS notification when no side panel can display an approval. */
  approvalNotifications: boolean
  /** Restore the last active browser conversation when the panel reopens. */
  autoResumeSession: boolean
  /** Follow the active tab automatically instead of showing a handoff prompt. */
  autoFollowActiveTab: boolean
}

const SETTINGS_DEFAULTS: Settings = {
  // 空地址 = 自动探测本机 dsh（零配置）；手动填地址时优先手动。
  bridgeUrl: '',
  token: '',
  // The feature is opt-in: the side panel triggers the connection unless the
  // user explicitly enables background auto-connect.
  autoConnect: false,
  sharePageContent: 'auto',
  trustedActionOrigins: [],
  trustedActionOriginsVersion: TRUSTED_ORIGINS_VERSION,
  approvalNotifications: true,
  autoResumeSession: true,
  autoFollowActiveTab: false,
}

/**
 * 自动探测的候选端口：
 * - dsh web（CLI）默认 3080，端口被占时依次回退 3081 / 3090；
 * - 官方 DSH Desktop 使用 `--port 0`；桥插件在 43189 发布当前实际桥地址；
 * - 14389 为历史桌面应用端口，保留兼容旧版；
 * - 43190 是独立 `dsh-browser-mcp` 宿主的默认端口（无 DSH 时使用）。
 */
const DISCOVERY_PORTS = [3080, 3081, 3090, 14389, 43189, 43190]
const LEGACY_LOCAL_URL = 'ws://127.0.0.1:3080'

/** 探测本机 dsh 的桥地址：fetch /ext/bridge-config 直到成功。 */
async function discoverBridge(shouldContinue: () => boolean = () => true): Promise<string | undefined> {
  for (const port of DISCOVERY_PORTS) {
    if (!shouldContinue()) return undefined
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ext/bridge-config`, {
        signal: AbortSignal.timeout(1_500),
      })
      if (!shouldContinue()) return undefined
      if (!response.ok) continue
      const body = await response.json() as { wsUrl?: unknown }
      if (typeof body.wsUrl === 'string' && body.wsUrl.startsWith('ws://')) return body.wsUrl
    } catch {
      // 该端口没有 dsh 或未挂桥：试下一个。
    }
  }
  return undefined
}

/** Avoid opening a noisy loopback WebSocket until the local bridge responds. */
async function probeBridge(url: string): Promise<boolean> {
  try {
    const target = new URL(url)
    if (target.hostname !== '127.0.0.1') return true
    target.protocol = target.protocol === 'wss:' ? 'https:' : 'http:'
    target.pathname = BRIDGE_CONFIG_PATH
    target.search = ''
    target.hash = ''
    const response = await fetch(target, { signal: AbortSignal.timeout(1_500) })
    if (!response.ok) return false
    const body = await response.json() as { wsUrl?: unknown }
    return typeof body.wsUrl === 'string' && body.wsUrl.startsWith('ws://')
  } catch {
    return false
  }
}

const STORAGE_KEY = 'dshSettings'
const TAB_AFFINITY_STORAGE_KEY = 'dshTabAffinity'

type StoredTabAffinity =
  | { controlledTabId: number; keptActiveTabId?: number; pinned?: true; sessionTabs?: Record<string, AffinityTab>; focusedSessionId?: string }
  | { lost: true; sessionTabs?: Record<string, AffinityTab>; focusedSessionId?: string }

let settings: Settings = { ...SETTINGS_DEFAULTS }
let caps: BridgeCaps | null = null
let bridge: BridgeClient | null = null
let rpc: ReturnType<typeof createRpc> | null = null
const panelPorts = new Set<chrome.runtime.Port>()
const BRIDGE_KEEPALIVE_ALARM = 'bridge-keepalive'
/** Invalidates an asynchronous discovery attempt when its panel lease ends. */
let bridgeStartRevision = 0
/** Pending automatic-discovery retry; null when no sweep is scheduled. */
let discoveryRetryTimer: ReturnType<typeof setTimeout> | undefined
/** 1-based retry attempt for the 5s→60s discovery backoff. */
let discoveryRetryAttempt = 0
/** Synthetic status while discovery is in flight or backing off with no client. */
let discoveryStatus: BridgeState | null = null
const interactionResponses = new InteractionResponseRouter()
const transientEvents = new TransientEventCache()
const tabAffinity = new TabAffinityController()
const sessionTabGroups = new SessionTabGroups({
  resolveTitle: lookUpSessionTitle,
  resolveGroup: async (sessionId) => {
    const tab = tabAffinity.getSessionTab(sessionId)
    if (tab?.tabId === undefined) return undefined
    const live = await chrome.tabs.get(tab.tabId).catch(() => undefined)
    return live !== undefined && live.groupId >= 0 ? live.groupId : undefined
  },
})
const pendingDedicatedTabs = new Map<string, Promise<AffinityTab | null>>()
const focusedWindow = new FocusedWindowTracker()
const selections = new SelectionTracker()
const recentSession = new RecentSessionTracker({
  read: async () => (await chrome.storage.session.get(RECENT_SESSION_STORAGE_KEY))[RECENT_SESSION_STORAGE_KEY],
  write: async (sessionId) => {
    await chrome.storage.session.set({ [RECENT_SESSION_STORAGE_KEY]: sessionId })
  },
})
/** Ephemeral allowlist: cleared when the last side panel closes or this worker restarts. */
const sessionTrustedActionOrigins = new Set<string>()
/** Session-scoped grants for advanced browser capabilities. */
const sessionAdvancedPermissions = new Map<string | symbol, Set<AdvancedBrowserPermission>>()
const DEFAULT_ADVANCED_PERMISSION_SESSION = Symbol('default-advanced-permissions')
/** Tool calls that can still be withdrawn by a bridge `tool.cancel` frame. */
const activeToolCalls = new Map<string, AbortController>()
let lastPersistedAffinity: string | undefined
let affinityPersistence = Promise.resolve()
/** Serialize settings writes so concurrent trust decisions cannot overwrite each other. */
let settingsPersistence = Promise.resolve()
/** Per-session snapshot refreshes preserve prompt ordering without cross-session cancellation. */
const sessionSnapshotRefreshes = new Map<string, Promise<void>>()
const activeFollowRefreshes = new Map<string, AbortController>()
const TAB_AFFINITY_REBIND_TIMEOUT_MS = 10_000

class TabAffinityRebindError extends Error {
  constructor(readonly code: 'no-active-tab' | 'timeout' | 'cancelled', message: string) {
    super(message)
    this.name = 'TabAffinityRebindError'
  }
}

function rebindAbortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new TabAffinityRebindError('cancelled', getUiLocale() === 'zh' ? '标签页绑定已取消' : 'Tab binding was cancelled')
}

function throwIfRebindAborted(signal: AbortSignal): void {
  if (signal.aborted) throw rebindAbortReason(signal)
}

/** Reject promptly on cancellation while safely consuming a late Chrome promise. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(rebindAbortReason(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(rebindAbortReason(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(rebindAbortReason(signal))
        else resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

async function loadSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(STORAGE_KEY)
  const raw = stored[STORAGE_KEY] as Partial<Settings> | undefined
  const migrateLegacyGlobalTrust = raw?.trustedActionOriginsVersion !== TRUSTED_ORIGINS_VERSION
    && hasGlobalTrustSentinel(raw?.trustedActionOrigins)
  const loaded = normalizeSettings({
    ...SETTINGS_DEFAULTS,
    ...raw,
    ...(migrateLegacyGlobalTrust
      ? { trustedActionOrigins: normalizeTrustedOrigins(raw?.trustedActionOrigins, false) }
      : {}),
  })
  const resetLegacyBridgeUrl = loaded.bridgeUrl === LEGACY_LOCAL_URL || loaded.bridgeUrl === `${LEGACY_LOCAL_URL}/`
  if (resetLegacyBridgeUrl) loaded.bridgeUrl = ''
  if (migrateLegacyGlobalTrust || resetLegacyBridgeUrl) {
    // A failed repair must not block startup: `loaded` is already safe in memory,
    // and the next worker load can retry the write.
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: loaded })
    } catch {
      // Keep the repaired in-memory settings even when storage is unavailable.
    }
  }
  return loaded
}

function hasGlobalTrustSentinel(value: unknown): boolean {
  return Array.isArray(value) && value.some((entry) =>
    typeof entry === 'string' && (entry.trim() === '*' || entry.trim() === '<all_urls>'))
}

function persistSettings(next: Partial<Settings>): Promise<void> {
  const write = settingsPersistence.then(async () => {
    const nextSettings = normalizeSettings({ ...settings, ...next })
    await chrome.storage.local.set({ [STORAGE_KEY]: nextSettings })
    settings = nextSettings
  })
  settingsPersistence = write.catch(() => {})
  return write
}

function normalizeSettings(candidate: Settings): Settings {
  const trusted = normalizeTrustedOrigins(candidate.trustedActionOrigins)
  const sharePageContent = candidate.sharePageContent === 'auto' || candidate.sharePageContent === 'off'
    ? candidate.sharePageContent
    : candidate.sharePageContent === 'ask' ? 'ask' : 'auto'
  return {
    ...candidate,
    sharePageContent,
    trustedActionOrigins: trusted,
    trustedActionOriginsVersion: TRUSTED_ORIGINS_VERSION,
    approvalNotifications: candidate.approvalNotifications !== false,
    autoResumeSession: candidate.autoResumeSession !== false,
    autoFollowActiveTab: candidate.autoFollowActiveTab === true,
    autoConnect: candidate.autoConnect === true,
  }
}

/** Settings load is shared by every lazy connection trigger. */
let settingsLoaded = false
const settingsReady = loadSettings().then((loaded) => {
  settings = loaded
  settingsLoaded = true
})

/**
 * Auto-connect is opt-in. When enabled, a blank bridgeUrl means zero-config
 * discovery (DSH 43189 / standalone MCP 43190); a configured URL pins the
 * target. When disabled, only an open side panel starts the bridge.
 */
function autoConnectActive(): boolean {
  return settingsLoaded && settings.autoConnect
}

/** The bridge should stay connected while a panel is open or auto-connect is active. */
function bridgeShouldRun(): boolean {
  return panelPorts.size > 0 || autoConnectActive()
}

/** Current status, including discovery sweeps that have no BridgeClient yet. */
function currentBridgeState(): BridgeState {
  return bridge?.state ?? discoveryStatus ?? 'stopped'
}

function clearDiscoveryRetry(): void {
  if (discoveryRetryTimer !== undefined) {
    clearTimeout(discoveryRetryTimer)
    discoveryRetryTimer = undefined
  }
}

function resetDiscoveryRetry(): void {
  clearDiscoveryRetry()
  discoveryRetryAttempt = 0
}

/** Schedule the next blank-URL discovery sweep with exponential backoff. */
function scheduleDiscoveryRetry(): void {
  if (!autoConnectActive() || discoveryRetryTimer !== undefined) return
  discoveryRetryAttempt += 1
  const delay = discoveryRetryDelay(discoveryRetryAttempt)
  console.warn(`[dsh-browser] no local bridge found; retrying discovery in ${Math.round(delay / 1000)}s`)
  discoveryRetryTimer = setTimeout(() => {
    discoveryRetryTimer = undefined
    if (!autoConnectActive()) {
      discoveryStatus = null
      broadcastStatus()
      return
    }
    void startBridge()
  }, delay)
}

function armBridgeKeepalive(): void {
  chrome.alarms.create(BRIDGE_KEEPALIVE_ALARM, { periodInMinutes: 0.5 })
}

function disarmBridgeKeepalive(): void {
  void Promise.resolve(chrome.alarms.clear(BRIDGE_KEEPALIVE_ALARM)).catch(() => {})
}

function broadcastStatus(): void {
  const payload = { type: 'status', state: currentBridgeState(), caps }
  for (const port of panelPorts) {
    try { port.postMessage(payload) } catch { /* port already closed */ }
  }
}

/** Re-send the persisted session candidate after a bridge epoch ends. */
function refreshResumeHints(): void {
  for (const port of panelPorts) {
    void recentSession.ready.then(() => {
      if (!panelPorts.has(port)) return
      try { port.postMessage({ type: 'session.resume-hint', sessionId: recentSession.current() }) } catch { /* port closed */ }
    })
  }
}

function broadcastTabAffinity(): void {
  const payload = { type: 'tab-affinity', state: tabAffinity.snapshot() }
  for (const port of panelPorts) {
    try { port.postMessage(payload) } catch { /* port already closed */ }
  }
}

/** Which window each panel port belongs to, so a quote stays in its window. */
const panelWindows = new WeakMap<chrome.runtime.Port, number>()

/**
 * Send one window's selection to that window's panels only.
 *
 * A panel must never be offered a quote from a page its own window is not
 * looking at, which also keeps an incognito window's highlight out of a
 * normal window's composer.
 */
function broadcastSelection(windowId: number): void {
  const payload = { type: 'selection', selection: selections.current(windowId) }
  for (const port of panelPorts) {
    if (panelWindows.get(port) !== windowId) continue
    try { port.postMessage(payload) } catch { /* port already closed */ }
  }
}

function broadcastSelections(windowIds: readonly number[]): void {
  for (const windowId of windowIds) broadcastSelection(windowId)
}

/** Whether a window currently has a panel that can display its selection. */
function hasPanelInWindow(windowId: number): boolean {
  for (const port of panelPorts) {
    if (panelWindows.get(port) === windowId) return true
  }
  return false
}

/**
 * Tell a frame its quote is gone so re-selecting the same passage reports it
 * again; the content script deduplicates against the last text it sent.
 */
function resetSelectionDedupe(sources: readonly SelectionSource[]): void {
  for (const { tabId, frameId } of sources) {
    void Promise.resolve(chrome.tabs.sendMessage(
      tabId,
      { type: 'DSH_SELECTION_RESET' },
      { frameId },
    ))
      .catch(() => { /* no content script in this tab */ })
  }
}

/** Whether saved privacy settings currently allow page-selection capture. */
function selectionSharingEnabled(): boolean {
  // Until storage answers, `settings` still holds the defaults. Reporting the
  // default here would arm watchers for a user whose saved choice is `off`.
  return settingsLoaded && settings.sharePageContent !== 'off'
}

/** Page selections are captured only in a window with an open panel. */
function selectionWatchEnabled(windowId: number): boolean {
  return selectionSharingEnabled() && hasPanelInWindow(windowId)
}

let selectionWatchArmed = false
/** Distinguishes revisions issued by different MV3 worker lifetimes. */
const selectionWatchEpoch = crypto.randomUUID()
/** Orders arm/disarm commands so a slow delivery cannot undo a newer one. */
let selectionWatchRevision = 0

/**
 * Arm or disarm every content script. `selectionchange` fires on each drag in
 * each tab, so the watcher stays off until a panel can actually show a quote.
 *
 * Delivery is asynchronous, so each command carries a revision: a panel that
 * closes and reopens quickly must not leave watchers in the state of whichever
 * `tabs.query` happened to resolve last.
 */
function syncSelectionWatch(): void {
  const anyEnabled = selectionSharingEnabled()
    && [...panelPorts].some((port) => panelWindows.get(port) !== undefined)
  const wasArmed = selectionWatchArmed
  selectionWatchArmed = anyEnabled
  const revision = ++selectionWatchRevision
  if (wasArmed && !anyEnabled) {
    resetSelectionDedupe(selections.sourcesWithSelection())
    broadcastSelections(selections.clearAll())
  }
  void Promise.resolve(chrome.tabs.query({})).then((tabs) => {
    if (revision !== selectionWatchRevision) return
    for (const tab of tabs) {
      if (tab.id === undefined) continue
      const enabled = selectionWatchEnabled(tab.windowId)
      void Promise.resolve(chrome.tabs.sendMessage(tab.id, {
        type: 'DSH_SELECTION_WATCH',
        enabled,
        epoch: selectionWatchEpoch,
        revision,
      }))
        .catch(() => { /* no content script in this tab */ })
    }
  }).catch(() => {})
}

/**
 * Accept a capture from the page the user is actually looking at.
 *
 * `sender.tab` already carries the tab's window, active state, and incognito
 * flag, so admission needs no `chrome.tabs` call: a background page cannot
 * make the worker query Chrome by moving its own selection in a loop.
 */
function recordSelection(tab: chrome.tabs.Tab, frameId: number, value: unknown): void {
  if (!selectionWatchEnabled(tab.windowId)) return
  // Only the tab the user is looking at, in its own window, may set a quote.
  if (tab.id === undefined || tab.active !== true) return
  const capture = parseSelectionCapture(value)
  if (capture === null) return
  if (selections.capture({ windowId: tab.windowId, tabId: tab.id, frameId }, capture)) {
    broadcastSelection(tab.windowId)
  }
}

function broadcastEvent(frame: ServerFrame): void {
  for (const port of panelPorts) {
    try { port.postMessage({ type: 'event', frame }) } catch { /* port already closed */ }
  }
}

function broadcastApprovalResolved(id: string): void {
  for (const port of panelPorts) {
    try { port.postMessage({ type: 'approval.resolved', id }) } catch { /* port already closed */ }
  }
}

const APPROVAL_NOTIFICATION_PREFIX = 'dsh-browser-approval:'

function approvalNotificationId(id: string): string {
  return `${APPROVAL_NOTIFICATION_PREFIX}${id}`
}

function deliverApproval(request: ApprovalRequest): boolean {
  let delivered = false
  for (const port of panelPorts) {
    try {
      port.postMessage({ type: 'approval.request', request })
      delivered = true
    } catch { /* port already closed */ }
  }
  return delivered
}

function notifyApproval(request: ApprovalRequest, _windowId: number): void {
  if (!settings.approvalNotifications) return
  const copy = getUiLocale() === 'zh'
    ? {
        title: '浏览器操作等待确认',
        message: '点击通知打开 Agent 浏览器助手，并在 60 秒内确认或拒绝。',
      }
    : {
        title: 'Browser action awaiting approval',
        message: 'Click to open Agent Browser Assistant, then allow or deny within 60 seconds.',
      }
  void Promise.resolve(chrome.notifications.create(approvalNotificationId(request.id), {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('assets/icons/icon128.png'),
    title: copy.title,
    message: copy.message,
    requireInteraction: true,
  })).catch(() => {})
}

function clearApprovalNotification(id: string): void {
  void Promise.resolve(chrome.notifications.clear(approvalNotificationId(id))).catch(() => {})
}

const approvals = new ApprovalCoordinator({
  deliver: deliverApproval,
  notify: notifyApproval,
  clearNotification: clearApprovalNotification,
  resolved: broadcastApprovalResolved,
})

function responseMessages(): { unavailable: string; timeout: string; duplicate: string; disconnected: string } {
  return getUiLocale() === 'zh'
    ? {
        unavailable: '未连接 dsh，无法提交回答',
        timeout: '提交回答超时，请重试',
        duplicate: '回答请求编号重复，请重试',
        disconnected: 'dsh 连接已断开，请重新连接后再试',
      }
    : {
        unavailable: 'dsh is not connected, so the answer could not be sent',
        timeout: 'Sending the answer timed out. Try again.',
        duplicate: 'The answer request ID was duplicated. Try again.',
        disconnected: 'The dsh connection was lost. Reconnect and try again.',
      }
}

function cancelPendingApprovals(sessionId?: string): void {
  approvals.cancelAll(sessionId)
}

function summarizeTab(tab: chrome.tabs.Tab): AffinityTab | null {
  if (tab.id === undefined) return null
  if (tab.url !== undefined && (tab.url.startsWith('chrome-extension://') || tab.url.startsWith('chrome://') || tab.url.startsWith('edge://') || tab.url.startsWith('about:debugging'))) {
    return null
  }
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    title: tab.title ?? '',
    url: tab.url ?? '',
  }
}

function storedAffinity(): StoredTabAffinity | null {
  const state = tabAffinity.snapshot()
  const sessionTabs = tabAffinity.sessionMap()
  const hasSessionTabs = Object.keys(sessionTabs).length > 0
  const focusedSessionId = tabAffinity.focusedSession()
  const focus = focusedSessionId === null ? {} : { focusedSessionId }
  if (state.controlled !== null) {
    return {
      controlledTabId: state.controlled.tabId,
      ...(state.status === 'background' && state.active !== null
        ? { keptActiveTabId: state.active.tabId }
        : {}),
      ...(state.pinned ? { pinned: true as const } : {}),
      ...(hasSessionTabs ? { sessionTabs } : {}),
      ...focus,
    }
  }
  return state.status === 'lost'
    ? { lost: true, ...(hasSessionTabs ? { sessionTabs } : {}), ...focus }
    : (hasSessionTabs ? { lost: true, sessionTabs, ...focus } : null)
}

function persistTabAffinity(): void {
  const record = storedAffinity()
  const serialized = JSON.stringify(record)
  if (serialized === lastPersistedAffinity) return
  lastPersistedAffinity = serialized
  affinityPersistence = affinityPersistence.catch(() => {}).then(async () => {
    if (record === null) await chrome.storage.session.remove(TAB_AFFINITY_STORAGE_KEY)
    else await chrome.storage.session.set({ [TAB_AFFINITY_STORAGE_KEY]: record })
  }).catch(() => {
    if (lastPersistedAffinity === serialized) lastPersistedAffinity = undefined
  })
}

function observeActiveSummary(summary: AffinityTab): void {
  const previousState = tabAffinity.snapshot()
  const previousActiveTabId = previousState.active?.tabId
  if (!tabAffinity.observeActive(summary)) return
  const state = tabAffinity.snapshot()
  const activeTabChanged = previousActiveTabId !== summary.tabId
  // `keep-always` is an explicit per-binding choice, so its pin wins over the
  // global auto-follow preference. A controlled-tab loss clears the pin first,
  // allowing the configured recovery path to run again.
  if (activeTabChanged
    && settings.autoFollowActiveTab
    && !state.pinned
    && (state.status === 'handoff' || state.status === 'lost')) {
    automaticallyFollowActiveTab(state)
    return
  }
  if (previousState.status !== 'handoff' && state.status === 'handoff') {
    cancelTabAffinityWork()
  }
  persistTabAffinity()
  broadcastTabAffinity()
}

/** Cancel work tied to the old controlled tab before changing its binding. */
function cancelTabAffinityWork(): void {
  const focused = tabAffinity.focusedSession()
  if (focused !== null) {
    const sessionTab = tabAffinity.getSessionTab(focused)
    if (sessionTab === undefined) {
      activeFollowRefreshes.get(focused)?.abort()
      cancelPendingApprovals(focused)
    }
  } else {
    cancelPendingApprovals()
  }
}

/** Rebind to the active tab after the user explicitly enabled auto-follow. */
function automaticallyFollowActiveTab(state: ReturnType<typeof tabAffinity.snapshot> = tabAffinity.snapshot()): void {
  // A specific `keep-always` choice outranks the global auto-follow setting.
  // The pin is cleared when the controlled tab is rebound or closed, so this
  // guard cannot strand a lost binding permanently.
  if (state.pinned || (state.status !== 'handoff' && state.status !== 'lost') || state.active === null) return
  const sessionId = tabAffinity.focusedSession() ?? undefined
  const previousControlledTabId = state.controlled?.tabId
  cancelTabAffinityWork()
  if (!tabAffinity.decide('follow', state.revision, sessionId)) return
  const controlled = tabAffinity.snapshot().controlled
  if (previousControlledTabId !== undefined && previousControlledTabId !== controlled?.tabId) {
    resetTabSnapshot(previousControlledTabId)
  }
  if (controlled === null) return
  resetTabSnapshot(controlled.tabId)
  persistTabAffinity()
  broadcastTabAffinity()
  if (sessionId !== undefined) {
    void refreshFollowedPage(sessionId, controlled.tabId).catch(() => {})
  }
}

function observeActiveTab(tab: chrome.tabs.Tab): void {
  const summary = summarizeTab(tab)
  if (summary !== null) observeActiveSummary(summary)
}

async function syncActiveTab(windowId?: number, signal?: AbortSignal): Promise<chrome.tabs.Tab | undefined> {
  const queryRevision = focusedWindow.beginQuery()
  const query = windowId === undefined
    ? { active: true, lastFocusedWindow: true }
    : { active: true, windowId }
  try {
    const tabs = chrome.tabs.query(query)
    const [tab] = signal === undefined ? await tabs : await abortable(tabs, signal)
    if (signal !== undefined) throwIfRebindAborted(signal)
    if (tab === undefined) return undefined
    if (!focusedWindow.commitQuery(tab.windowId, queryRevision)) return undefined
    if (signal !== undefined) throwIfRebindAborted(signal)
    observeActiveTab(tab)
    return tab
  } catch {
    if (signal !== undefined && signal.aborted) throw rebindAbortReason(signal)
    return undefined
  }
}

async function restoreTabAffinity(): Promise<void> {
  let record: StoredTabAffinity | null = null
  try {
    const stored = await chrome.storage.session.get(TAB_AFFINITY_STORAGE_KEY)
    const candidate = stored[TAB_AFFINITY_STORAGE_KEY] as Partial<StoredTabAffinity> | undefined
    const controlledTabId = (candidate as { controlledTabId?: unknown } | undefined)?.controlledTabId
    const focusedSessionId = (candidate as { focusedSessionId?: unknown } | undefined)?.focusedSessionId
    const focus = typeof focusedSessionId === 'string' && focusedSessionId.trim() !== '' ? { focusedSessionId } : {}
    if (typeof controlledTabId === 'number' && Number.isInteger(controlledTabId) && controlledTabId >= 0) {
      const keptActiveTabId = (candidate as { keptActiveTabId?: unknown }).keptActiveTabId
      const sessionTabs = (candidate as { sessionTabs?: Record<string, AffinityTab> }).sessionTabs
      record = {
        controlledTabId,
        ...(typeof keptActiveTabId === 'number' && Number.isInteger(keptActiveTabId) && keptActiveTabId >= 0
          ? { keptActiveTabId }
          : {}),
        ...((candidate as { pinned?: unknown }).pinned === true ? { pinned: true as const } : {}),
        ...(typeof sessionTabs === 'object' && sessionTabs !== null ? { sessionTabs } : {}),
        ...focus,
      }
    } else if ((candidate as { lost?: unknown } | undefined)?.lost === true) {
      const sessionTabs = (candidate as { sessionTabs?: Record<string, AffinityTab> }).sessionTabs
      record = {
        lost: true,
        ...(typeof sessionTabs === 'object' && sessionTabs !== null ? { sessionTabs } : {}),
        ...focus,
      }
    }
    lastPersistedAffinity = candidate === undefined || record !== null
      ? JSON.stringify(record)
      : undefined
  } catch {
    // Session storage is a survival aid, not a reason to disable the bridge.
  }

  if (record?.sessionTabs !== undefined) {
    const restoredSessions: Record<string, AffinityTab> = {}
    for (const [sid, storedTab] of Object.entries(record.sessionTabs)) {
      if (typeof storedTab?.tabId !== 'number' || !Number.isInteger(storedTab.tabId) || storedTab.tabId < 0) continue
      try {
        const live = summarizeTab(await chrome.tabs.get(storedTab.tabId))
        if (live !== null) restoredSessions[sid] = live
      } catch {
        // Closed tabs are deliberately pruned so the session fails closed.
      }
    }
    tabAffinity.restoreSessionTabs(restoredSessions)
  }
  tabAffinity.restoreFocusedSession(record?.focusedSessionId ?? null)

  if (record !== null && 'controlledTabId' in record) {
    try {
      const controlled = summarizeTab(await chrome.tabs.get(record.controlledTabId))
      if (controlled === null) tabAffinity.restoreLost()
      else tabAffinity.restoreControlled(controlled)
    } catch {
      tabAffinity.restoreLost()
    }
  } else if (record?.lost === true) {
    tabAffinity.restoreLost()
  }

  // Restore the pin before syncing the active tab: otherwise the sync would
  // surface a handoff prompt for a switch the user already said not to ask about.
  if (record !== null && 'pinned' in record && record.pinned === true) tabAffinity.restorePinned()
  await syncActiveTab()
  if (record !== null && 'keptActiveTabId' in record) {
    const state = tabAffinity.snapshot()
    if (state.status === 'handoff' && state.active?.tabId === record.keptActiveTabId) {
      tabAffinity.decide('keep', state.revision)
    }
  }
  persistTabAffinity()
  broadcastTabAffinity()
}

const affinityReady = restoreTabAffinity()

// Settings and tab affinity restore independently. Reconcile a handoff once
// both are ready so auto-follow also works after a service-worker restart.
void Promise.all([settingsReady, affinityReady]).then(() => {
  if (settings.autoFollowActiveTab) automaticallyFollowActiveTab()
}).catch(() => {})

/** Open a dedicated tab for one session and bind it. */
async function createDedicatedTabForSession(sessionId: string, groupSessionId = sessionId, focus = false): Promise<AffinityTab | null> {
  const sid = sessionId.trim()
  if (sid === '') return null
  let pending = pendingDedicatedTabs.get(sid)
  if (pending === undefined) {
    pending = openDedicatedTab(sid, groupSessionId, focus).finally(() => pendingDedicatedTabs.delete(sid))
    pendingDedicatedTabs.set(sid, pending)
  }
  const tab = await pending
  if (focus && tab !== null && tabAffinity.focusSession(sid)) {
    persistTabAffinity()
    broadcastTabAffinity()
  }
  return tab
}

async function openDedicatedTab(sessionId: string, groupSessionId: string, focus: boolean): Promise<AffinityTab | null> {
  try {
    if (typeof chrome.tabs.create !== 'function') return null
    const existing = tabAffinity.getSessionTab(sessionId)
    if (existing !== undefined) return existing
    const active = focus && !sessionTabGroups.available
    const tab = await sessionTabGroups.createTab(groupSessionId, { url: 'about:blank', active })
    const summary = summarizeTab(tab)
    if (summary === null) return null
    // An explicit attach or open may have bound the session while Chrome created this placeholder.
    const current = tabAffinity.getSessionTab(sessionId)
    if (current !== undefined) {
      await chrome.tabs.remove(summary.tabId).catch(() => {})
      return current
    }
    const focusedSession = tabAffinity.focusedSession()
    if (active) {
      tabAffinity.bindNewSession(sessionId, summary)
    } else if (sessionTabGroups.available && (focus || focusedSession === null || focusedSession === sessionId)) {
      tabAffinity.rebindControlled(summary, sessionId)
    } else {
      tabAffinity.bindSession(sessionId, summary)
    }
    resetTabSnapshot(summary.tabId)
    persistTabAffinity()
    broadcastTabAffinity()
    return summary
  } catch {
    return null
  }
}

/** Bind at prompt submission so a switch while the model is thinking is visible. */
async function ensureInitialTabBinding(sessionId?: string, groupSessionId = sessionId): Promise<boolean> {
  await affinityReady
  if (tabAffinity.resolveTarget(sessionId).kind !== 'initial') return true
  try {
    if (sessionId !== undefined && sessionId.trim() !== '') {
      const dedicated = await createDedicatedTabForSession(sessionId, groupSessionId)
      if (dedicated !== null || sessionTabGroups.available) return dedicated !== null
    }
    const tab = await syncActiveTab()
    const summary = tab === undefined ? null : summarizeTab(tab)
    if (summary === null) return false
    if (tabAffinity.bindInitial(summary, sessionId)) {
      persistTabAffinity()
      broadcastTabAffinity()
    }
    return true
  } catch {
    return false
  }
}

function affinityFailure(kind: 'handoff' | 'lost' | 'missing'): ToolAnswer {
  if (kind === 'handoff') {
    return {
      ok: false,
      error: { code: 'action-failed', message: 'The user switched tabs, so browser operations are paused. In the side panel, choose whether to keep the previous page or follow the current page.' },
    }
  }
  if (kind === 'lost') {
    return {
      ok: false,
      error: { code: 'content-unavailable', message: 'The controlled tab was closed. Select the current page in the side panel before retrying.' },
    }
  }
  return { ok: false, error: { code: 'no-active-tab', message: 'No active tab is available for browser operations.' } }
}

/** Resolve one stable tab target without allowing a manual switch to drift it. */
async function resolveToolTab(sessionId?: string, groupSessionId = sessionId): Promise<Pick<chrome.tabs.Tab, 'id' | 'url' | 'windowId'> | ToolAnswer> {
  await affinityReady
  // Do not let the global auto-follow setting override an explicit
  // `keep-always` pin. The pinned binding remains the sole target until the
  // user chooses `ask-again`, follows the active tab, or changes the binding.
  if (settings.autoFollowActiveTab && sessionId === undefined && !tabAffinity.snapshot().pinned) {
    try {
      const activeTab = await syncActiveTab()
      if (activeTab !== undefined) {
        const summary = summarizeTab(activeTab)
        if (summary !== null) {
          const currentState = tabAffinity.snapshot()
          const currentTab = currentState.controlled
          if (!currentState.pinned && (currentTab === null || currentTab.tabId !== activeTab.id)) {
            tabAffinity.rebindActive(summary)
            persistTabAffinity()
            broadcastTabAffinity()
          }
        }
      }
    } catch {}
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const resolution = tabAffinity.resolveTarget(sessionId)
    if (resolution.kind === 'handoff') return affinityFailure('handoff')
    if (resolution.kind === 'lost') {
      if (sessionId !== undefined && sessionId.trim() !== '') {
        const dedicated = await createDedicatedTabForSession(sessionId, groupSessionId)
        if (dedicated !== null) continue
      }
      return affinityFailure('lost')
    }
    if (resolution.kind === 'initial') {
      if (!await ensureInitialTabBinding(sessionId, groupSessionId)) return affinityFailure('missing')
      continue
    }
    try {
      const tab = await chrome.tabs.get(resolution.tab.tabId)
      const summary = summarizeTab(tab)
      if (summary === null) return affinityFailure('missing')
      if (tabAffinity.observeTab(summary)) broadcastTabAffinity()
      const current = tabAffinity.resolveTarget(sessionId)
      if (current.kind === 'handoff') return affinityFailure('handoff')
      if (current.kind === 'lost') {
        if (sessionId !== undefined && sessionId.trim() !== '') {
          const dedicated = await createDedicatedTabForSession(sessionId, groupSessionId)
          if (dedicated !== null) continue
        }
        return affinityFailure('lost')
      }
      if (current.kind === 'target' && current.tab.tabId === summary.tabId) return tab
    } catch {
      const affectedSessions = tabAffinity.sessionIdsForTab(resolution.tab.tabId)
      if (tabAffinity.removeTab(resolution.tab.tabId)) {
        for (const sid of affectedSessions) {
          activeFollowRefreshes.get(sid)?.abort()
          cancelPendingApprovals(sid)
        }
        if (settings.autoFollowActiveTab && sessionId === undefined) automaticallyFollowActiveTab()
        persistTabAffinity()
        broadcastTabAffinity()
      }
      if (sessionId !== undefined && sessionId.trim() !== '') {
        const dedicated = await createDedicatedTabForSession(sessionId, groupSessionId)
        if (dedicated !== null) continue
      }
      return affinityFailure('lost')
    }
  }
  return affinityFailure('handoff')
}

/** Pick a window for browser_open_tab without changing the current session target. */
async function resolveOpenTabWindow(sessionId?: string, groupSessionId = sessionId): Promise<{ windowId: number } | ToolAnswer> {
  await affinityReady
  const resolution = tabAffinity.resolveTarget(sessionId)
  if (resolution.kind === 'handoff') return affinityFailure('handoff')
  const group = await sessionTabGroups.get(groupSessionId)
  if (group !== undefined) return { windowId: group.windowId }
  if (resolution.kind === 'target') {
    try {
      const tab = await chrome.tabs.get(resolution.tab.tabId)
      return { windowId: tab.windowId }
    } catch {
      // Fall through to the focused window when the prior target is gone.
    }
  }
  try {
    const focused = await chrome.windows.getLastFocused()
    if (focused.id !== undefined) return { windowId: focused.id }
  } catch {
    // Fall through to active-tab lookup.
  }
  const [fallback] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (fallback?.windowId !== undefined) return { windowId: fallback.windowId }
  return affinityFailure('missing')
}

function removeOrphanBlankTab(previous: AffinityTab | undefined, replacementTabId: number): void {
  if (previous === undefined || previous.tabId === replacementTabId || previous.url !== 'about:blank') return
  if (tabAffinity.sessionIdsForTab(previous.tabId).length !== 0) return
  void chrome.tabs.get(previous.tabId).then((tab) => {
    if (tab.url === 'about:blank' && !tab.pendingUrl && tabAffinity.sessionIdsForTab(previous.tabId).length === 0) {
      return chrome.tabs.remove(previous.tabId)
    }
  }).catch(() => {})
}

/** Attach one model-selected tab to the calling session without activating it. */
async function followSelectedTab(tab: chrome.tabs.Tab, sessionId?: string): Promise<void> {
  const summary = summarizeTab(tab)
  if (summary === null) throw new Error('The selected tab is protected and cannot be followed.')
  const sid = sessionId ?? tabAffinity.focusedSession()
  if (sid !== undefined && sid !== null && sid.trim() !== '') {
    const previous = tabAffinity.attachSessionTab(sid, summary)
    removeOrphanBlankTab(previous, summary.tabId)
  } else {
    tabAffinity.rebindActive(summary)
  }
  resetTabSnapshot(summary.tabId)
  persistTabAffinity()
  broadcastTabAffinity()
}

/** Commit a newly opened tab to the current session, preserving dedicated-tab isolation. */
function bindOpenedTab(tab: chrome.tabs.Tab, sessionId?: string, options: { active?: boolean } = {}): boolean {
  const summary = summarizeTab(tab)
  if (summary === null) return false
  const sid = sessionId ?? tabAffinity.focusedSession()
  if (sid !== undefined && sid !== null && sid.trim() !== '') {
    const previous = tabAffinity.attachSessionTab(sid, summary)
    removeOrphanBlankTab(previous, summary.tabId)
  }
  // A tool call from another session may update its own target, but must
  // not replace the visible panel session's controlled/active binding.
  if (sid === undefined || sid === null || tabAffinity.focusedSession() === sid) {
    bindOpenedTabAffinity(tabAffinity, summary, {
      active: options.active,
      ...(sid === undefined || sid === null ? {} : { sessionId: sid }),
    })
  }
  resetTabSnapshot(summary.tabId)
  persistTabAffinity()
  broadcastTabAffinity()
  return true
}

function advancedPermissionSessionKey(sessionId?: string): string | symbol {
  const normalized = sessionId?.trim()
  return normalized === undefined || normalized === '' ? DEFAULT_ADVANCED_PERMISSION_SESSION : normalized
}

function hasAdvancedSessionPermission(permission: AdvancedBrowserPermission, sessionId?: string): boolean {
  return sessionAdvancedPermissions.get(advancedPermissionSessionKey(sessionId))?.has(permission) === true
}

function grantAdvancedSessionPermission(permission: AdvancedBrowserPermission, sessionId?: string): void {
  const key = advancedPermissionSessionKey(sessionId)
  const granted = sessionAdvancedPermissions.get(key) ?? new Set<AdvancedBrowserPermission>()
  granted.add(permission)
  sessionAdvancedPermissions.set(key, granted)
}

async function authorizeToolCall(
  prompt: ApprovalPrompt,
  signal: AbortSignal,
  windowId: number,
  sessionId?: string,
): Promise<ApprovalAuthorization> {
  await settingsReady
  if (signal.aborted) return 'cancelled'
  const effectiveSessionId = sessionId ?? tabAffinity.focusedSession() ?? undefined
  if (prompt.kind === 'action' && prompt.advancedPermission !== undefined
    && hasAdvancedSessionPermission(prompt.advancedPermission, effectiveSessionId)) {
    return 'approved'
  }
  if (actionCoveredByTrustedOrigins(
    prompt,
    sessionTrustedActionOrigins,
    settings.trustedActionOrigins,
  )) {
    return 'approved'
  }
  const result: ApprovalRequestResult = await approvals.request(prompt, signal, windowId, sessionId)
  if (signal.aborted) return 'cancelled'
  if (result.status !== 'decision') return result.status
  const { decision } = result
  if (decision === 'always-allow-reads' && prompt.kind === 'read') {
    await persistSettings({ sharePageContent: 'auto' })
    return 'approved'
  }
  if (decision === 'trust-session' && prompt.kind === 'action') {
    if (prompt.advancedPermission !== undefined) {
      grantAdvancedSessionPermission(prompt.advancedPermission, effectiveSessionId)
      return 'approved'
    }
    if (prompt.canTrust && prompt.origins.length === 1) {
      sessionTrustedActionOrigins.add(prompt.origins[0]!)
      return 'approved'
    }
  }
  // Permanent trust is opt-in and only applies to one stable origin at a time.
  if (decision === 'trust-origin' && prompt.kind === 'action' && prompt.canTrust && prompt.origins.length === 1) {
    await persistSettings({ trustedActionOrigins: [...settings.trustedActionOrigins, prompt.origins[0]!] })
    return 'approved'
  }
  return decision === 'allow-once' ? 'approved' : 'denied'
}

/** Capture the newly controlled tab and seed it into this session's next Agent step. */
async function refreshFollowedPage(sessionId: string, tabId: number): Promise<void> {
  activeFollowRefreshes.get(sessionId)?.abort()
  const controller = new AbortController()
  activeFollowRefreshes.set(sessionId, controller)
  try {
    const target = await resolveToolTab(sessionId)
    if ('ok' in target || target.id !== tabId || controller.signal.aborted) return
    const budget = caps === null
      ? undefined
      : { maxItems: caps.maxInteractiveItems, maxChars: caps.snapshotMaxChars }
    const answer = await dispatchToolCall(
      { id: crypto.randomUUID(), name: 'browser_snapshot', args: {} },
      settings.sharePageContent,
      budget,
      (prompt) => authorizeToolCall(prompt, controller.signal, target.windowId, sessionId),
      controller.signal,
      target,
      () => target.id !== undefined && tabAffinity.allowsTarget(target.id, sessionId),
    )
    if (!answer.ok || controller.signal.aborted || !tabAffinity.allowsTarget(tabId, sessionId)) return
    if (typeof answer.result !== 'object' || answer.result === null) return
    const snapshot = (answer.result as { text?: unknown }).text
    if (typeof snapshot !== 'string' || snapshot.trim() === '') return
    await gatewayRpc(BRIDGE_INJECT_BROWSER_SNAPSHOT_METHOD, { sessionId, snapshot })
  } finally {
    if (activeFollowRefreshes.get(sessionId) === controller) activeFollowRefreshes.delete(sessionId)
  }
}

async function refreshSessionSnapshot(sessionId: string): Promise<void> {
  await affinityReady
  const target = await resolveToolTab(sessionId)
  if (!('ok' in target) && target.id !== undefined) {
    await refreshFollowedPage(sessionId, target.id)
  }
}

async function resolveTabAffinityResponse(response: {
  revision: number
  decision: TabAffinityDecision
  sessionId: unknown
}): Promise<void> {
  await affinityReady
  await syncActiveTab()
  const sid = typeof response.sessionId === 'string' ? response.sessionId : undefined
  const accepted = tabAffinity.decide(response.decision, response.revision, sid)
  const controlled = accepted && response.decision === 'follow'
    ? tabAffinity.snapshot().controlled
    : null
  if (controlled !== null) resetTabSnapshot(controlled.tabId)
  if (accepted) persistTabAffinity()
  broadcastTabAffinity()
  if (controlled !== null && typeof response.sessionId === 'string' && response.sessionId.trim() !== '') {
    await refreshFollowedPage(response.sessionId, controlled.tabId)
  }
}

/** Move browser control to the current tab only after a fresh, valid query. */
async function rebindTabAffinityToActive(signal: AbortSignal, sessionId?: string): Promise<void> {
  await abortable(affinityReady, signal)
  const tab = await syncActiveTab(undefined, signal)
  throwIfRebindAborted(signal)
  const summary = tab === undefined ? null : summarizeTab(tab)
  if (summary === null) {
    throw new TabAffinityRebindError('no-active-tab', getUiLocale() === 'zh'
      ? '无法确定当前标签页，原会话和标签页绑定保持不变'
      : 'The current tab could not be determined; the existing session and tab binding were left unchanged')
  }

  const previousControlledTabId = tabAffinity.snapshot().controlled?.tabId
  if (sessionId !== undefined) {
    activeFollowRefreshes.get(sessionId)?.abort()
    cancelPendingApprovals(sessionId)
  }
  tabAffinity.rebindActive(summary, sessionId)
  if (previousControlledTabId !== undefined && previousControlledTabId !== summary.tabId) {
    resetTabSnapshot(previousControlledTabId)
  }
  resetTabSnapshot(summary.tabId)
  persistTabAffinity()
  broadcastTabAffinity()
}

/** 把协商的快照预算下发到受控页（尚未绑定时使用活动页）。 */
async function pushBudgetToControlledTab(negotiated: BridgeCaps): Promise<void> {
  await affinityReady
  const resolution = tabAffinity.resolveTarget()
  const tabId = resolution.kind === 'target'
    ? resolution.tab.tabId
    : resolution.kind === 'initial'
      ? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id
      : undefined
  if (tabId === undefined) return
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_BUDGET',
      budget: { maxItems: negotiated.maxInteractiveItems, maxChars: negotiated.snapshotMaxChars },
    })
  } catch {
    // 页面尚未注入 content script：下一次快照仍用默认预算，可接受。
  }
}

async function handleAttachTabCall(
  call: ToolCall,
  signal: AbortSignal,
  commitAction?: () => void,
): Promise<ToolAnswer> {
  const rawId = call.args.tabId
  const tabId = typeof rawId === 'number' && Number.isInteger(rawId) && rawId > 0 ? rawId : undefined
  if (tabId === undefined) {
    return { ok: false, error: { code: 'bad-args', message: 'browser_attach_tab: tabId must be a positive integer.' } }
  }
  try {
    const targetTab = await chrome.tabs.get(tabId)
    const summary = summarizeTab(targetTab)
    if (summary === null) {
      return { ok: false, error: { code: 'bad-args', message: `Tab ${tabId} is a protected internal page and cannot be attached.` } }
    }
    if (signal.aborted) return { ok: false, error: { code: 'bridge-closed', message: 'The browser tool call was cancelled.' } }
    const origin = typeof targetTab.url === 'string' && /^https?:\/\//i.test(targetTab.url)
      ? new URL(targetTab.url).origin
      : undefined
    const effectiveSessionId = call.sessionId ?? tabAffinity.focusedSession() ?? undefined
    const authorization = await authorizeToolCall({
      kind: 'action',
      action: 'browser_attach_tab',
      summary: `Attach this session to tab ${tabId} (${origin ?? 'unknown origin'}).`,
      origins: origin === undefined ? [] : [origin],
      canTrust: origin !== undefined,

    }, signal, targetTab.windowId, effectiveSessionId)
    if (authorization !== 'approved') {
      return { ok: false, error: { code: authorization === 'timed-out' ? 'timeout' : authorization === 'cancelled' ? 'bridge-closed' : 'action-failed', message: authorization === 'denied' ? 'The user denied the browser approval request for "browser_attach_tab".' : 'The browser approval request for "browser_attach_tab" could not be completed.' } }
    }
    const currentTab = await chrome.tabs.get(tabId)
    if ((currentTab.url ?? '') !== (targetTab.url ?? '')) {
      return { ok: false, error: { code: 'content-unavailable', message: 'The selected tab changed while approval was pending. Call browser_list_tabs again before retrying.' } }
    }
    const sid = effectiveSessionId ?? 'default'
    commitAction?.()
    const previous = tabAffinity.attachSessionTab(sid, summarizeTab(currentTab) ?? summary)
    // An anonymous caller (control route / standalone MCP host) has no panel
    // session to associate with this binding. attachSessionTab would make the
    // synthetic 'default' id the focused session; later approvals would then
    // carry a session the panel cannot load and the dialog would stay hidden.
    // Keep the tab binding, but leave the focused session empty.
    if (call.sessionId === undefined) tabAffinity.restoreFocusedSession(null)
    removeOrphanBlankTab(previous, tabId)
    resetTabSnapshot(tabId)
    persistTabAffinity()
    broadcastTabAffinity()
    return {
      ok: true,
      result: {
        text: `Successfully attached session to tab ${targetTab.id} (${origin ?? 'unknown origin'}). Subsequent browser actions in this session will operate on this tab.`,
      },
    }
  } catch (err: unknown) {
    return { ok: false, error: { code: 'bad-args', message: `Tab ${tabId} does not exist or was closed: ${err instanceof Error ? err.message : String(err)}` } }
  }
}

/** Route one tool.call frame to the user-approved controlled tab. */
function routeToolCall(call: ToolCall): void {
  if (bridge === null) return
  recentSession.remember(call.sessionId)
  const groupSessionId = call.groupSessionId ?? call.sessionId
  if (call.groupTitle !== undefined) void sessionTabGroups.rememberTitle(groupSessionId, call.groupTitle)
  activeToolCalls.get(call.id)?.abort()
  const controller = new AbortController()
  activeToolCalls.set(call.id, controller)
  let committed = false
  const commitAction = (): void => { committed = true }
  const expiryTimer = call.expiresAt === undefined
    ? undefined
    : setTimeout(() => { if (!committed) controller.abort() }, Math.max(0, call.expiresAt - Date.now()))

  if (call.name === 'browser_attach_tab') {
    const owner = bridge
    void handleAttachTabCall(call, controller.signal, commitAction).then((answer) => {
      if (activeToolCalls.get(call.id) !== controller || bridge !== owner) return
      if (controller.signal.aborted) {
        owner.send({
          t: 'tool.result',
          id: call.id,
          ok: false,
          error: { code: 'action-failed', message: 'Tool call was cancelled' },
        })
        return
      }
      owner.send(answer.ok
        ? { t: 'tool.result', id: call.id, ok: true, result: answer.result }
        : { t: 'tool.result', id: call.id, ok: false, error: answer.error! })
    }, (error: unknown) => {
      if (activeToolCalls.get(call.id) !== controller || bridge !== owner) return
      owner.send({
        t: 'tool.result',
        id: call.id,
        ok: false,
        error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
      })
    }).finally(() => {
      if (expiryTimer !== undefined) clearTimeout(expiryTimer)
      if (activeToolCalls.get(call.id) === controller) activeToolCalls.delete(call.id)
    })
    return
  }

  const owner = bridge
  const budget = caps === null
    ? undefined
    : { maxItems: caps.maxInteractiveItems, maxChars: caps.snapshotMaxChars }
  const managementDispatch = async (): Promise<ToolAnswer> => {
    await affinityReady
    const affinity = tabAffinity.snapshot()
    let windowId = affinity.active?.windowId ?? affinity.controlled?.windowId
    if (windowId === undefined) {
      try { windowId = (await chrome.windows.getLastFocused()).id } catch { /* approval will fail closed */ }
    }
    const controlledTabId = call.sessionId === undefined
      ? affinity.controlled?.tabId
      : tabAffinity.getSessionTab(call.sessionId)?.tabId
    const group = call.name === 'browser_list_tabs' ? await sessionTabGroups.get(groupSessionId) : undefined
    const context: TabManagementContext = {
      unrestrictedAccess: false,
      ...(controlledTabId === undefined ? {} : { controlledTabId }),
      ...(group === undefined ? {} : { sessionGroupId: group.id }),
      followTab: (tab) => followSelectedTab(tab, call.sessionId),
      commitAction,
    }
    return dispatchToolCall(
      call,
      settings.sharePageContent,
      budget,
      (prompt) => authorizeToolCall(prompt, controller.signal, windowId ?? 0, call.sessionId),
      controller.signal,
      undefined,
      undefined,
      context,
    )
  }
  /**
   * Complete a background dispatch without ever resolving a page target first.
   * Tab-collection tools are not implemented by content.js, so keep this
   * boundary explicit rather than hiding it in a nested dispatch expression.
   */
  const sendResult = (operation: Promise<ToolAnswer>): void => {
    void operation.then((answer) => {
      if (activeToolCalls.get(call.id) !== controller || bridge !== owner) return
      if (controller.signal.aborted) {
        owner.send({ t: 'tool.result', id: call.id, ok: false, error: { code: 'action-failed', message: 'Tool call was cancelled' } })
        return
      }
      owner.send(answer.ok
        ? { t: 'tool.result', id: call.id, ok: true, result: answer.result }
        : { t: 'tool.result', id: call.id, ok: false, error: answer.error! })
    }, (error: unknown) => {
      if (activeToolCalls.get(call.id) !== controller || bridge !== owner) return
      owner.send({
        t: 'tool.result',
        id: call.id,
        ok: false,
        error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
      })
    }).finally(() => {
      if (expiryTimer !== undefined) clearTimeout(expiryTimer)
      if (activeToolCalls.get(call.id) === controller) activeToolCalls.delete(call.id)
    })
  }

  // These branches intentionally precede resolveToolTab: neither operation
  // should ever be handed to the page content script, even for bound sessions.
  if (isTabManagementTool(call.name)) {
    sendResult(managementDispatch())
    return
  }
  if (call.name === 'browser_open_tab') {
    const openCall = sessionTabGroups.available && call.sessionId?.trim() && call.args.active === undefined
      ? { ...call, args: { ...call.args, active: false } }
      : call
    sendResult(resolveOpenTabWindow(call.sessionId, groupSessionId).then((target) => 'ok' in target
      ? target
      : dispatchOpenTab(
          openCall,
          (active) => sessionTabGroups.createTab(groupSessionId, { url: 'about:blank', active, windowId: target.windowId }),
          settings.sharePageContent,
          budget,
          (prompt) => authorizeToolCall(prompt, controller.signal, target.windowId, call.sessionId),
          controller.signal,
          (tab) => bindOpenedTab(tab, call.sessionId, { active: openCall.args.active !== false }),
          (tabId) => tabAffinity.allowsTarget(tabId, call.sessionId),
          commitAction,
        )))
    return
  }
  sendResult(resolveToolTab(call.sessionId, groupSessionId).then((target) => 'ok' in target
    ? target
    : dispatchToolCall(
        call,
        settings.sharePageContent,
        budget,
        (prompt) => authorizeToolCall(prompt, controller.signal, target.windowId, call.sessionId),
        controller.signal,
        target,
        () => target.id !== undefined && tabAffinity.allowsTarget(target.id, call.sessionId),
      )))
}

function cancelToolCall(id: string): void {
  activeToolCalls.get(id)?.abort()
}

function cancelAllToolCalls(): void {
  for (const controller of activeToolCalls.values()) controller.abort()
  activeToolCalls.clear()
}

/** (Re)start the bridge with the current settings. 零配置：地址留空时自动探测；回环连接无需 token。 */
async function startBridge(): Promise<void> {
  const revision = ++bridgeStartRevision
  clearDiscoveryRetry()
  if (!bridgeShouldRun()) {
    discoveryStatus = null
    return
  }
  // Let the affinity restore finish before the bridge generation starts, so a
  // late storage read cannot re-install a focused session after the
  // stopped-generation reset below.
  await affinityReady.catch(() => {})
  if (revision !== bridgeStartRevision || !bridgeShouldRun()) {
    discoveryStatus = null
    return
  }
  let url = settings.bridgeUrl
  if (url === '') {
    // Blank address = zero-config sweep across the local DSH/MCP ports.
    discoveryStatus = 'connecting'
    broadcastStatus()
    url = await discoverBridge(() => revision === bridgeStartRevision && bridgeShouldRun()) ?? ''
  }
  // Discovery is asynchronous. A panel may have closed, auto-connect may have
  // been turned off, or a newer settings update may have started while its
  // fetches were in flight.
  if (revision !== bridgeStartRevision || !bridgeShouldRun()) {
    discoveryStatus = null
    broadcastStatus()
    return
  }
  if (url === '') {
    bridge?.stop()
    bridge = null
    rpc = null
    if (autoConnectActive()) {
      // Keep retrying with 5s→60s backoff; the panel sees "Reconnecting…".
      discoveryStatus = 'reconnecting'
      broadcastStatus()
      scheduleDiscoveryRetry()
    } else {
      // Side-panel-triggered mode: no automatic retry, show disconnected.
      discoveryStatus = null
      discoveryRetryAttempt = 0
      broadcastStatus()
    }
    return
  }
  discoveryRetryAttempt = 0
  discoveryStatus = null
  // 手动填的地址常只有主机部分（如 ws://127.0.0.1:3080）；桥路径是协议
  // 常量，缺省时自动补全，避免连到根路径失败。
  try {
    const parsed = new URL(url)
    if (parsed.pathname === '' || parsed.pathname === '/') parsed.pathname = BRIDGE_PATH
    url = parsed.toString()
  } catch {
    // 非法 URL 原样交给 WebSocket 构造函数报错。
  }
  if (bridge === null) {
    const client = new BridgeClient({
      onStateChange: (state) => {
        if (state !== 'connected') {
          sessionAdvancedPermissions.clear()
          cancelAllToolCalls()
          interactionResponses.failAll(responseMessages().disconnected)
          transientEvents.clear()
        }
        if (state === 'stopped') {
          // A stopped generation ends the panel's session association. Clear
          // the focused session so a later tool call without an explicit
          // sessionId cannot attach a stale session to an approval request the
          // panel can no longer display.
          tabAffinity.restoreFocusedSession(null)
        }
        broadcastStatus()
        if (state === 'stopped') refreshResumeHints()
        if (state === 'stopped' && panelPorts.size === 0 && !autoConnectActive()) disarmBridgeKeepalive()
      },
      onFrame: (frame) => {
        if (frame.t === 'event') {
          recentSession.noteActivity(sessionIdFromFrame(frame))
          const titled = sessionTitleFromFrame(frame)
          if (titled !== undefined) void sessionTabGroups.rememberTitle(titled.sessionId, titled.title)
          transientEvents.ingest(frame)
          broadcastEvent(frame)
        }
        else if (frame.t === 'tool.call') routeToolCall(frame)
        else if (frame.t === 'tool.cancel') cancelToolCall(frame.id)
        else if (frame.t === 'respond.result') interactionResponses.route(frame)
        // rpc.result is settled by the rpc facade (wrapped below).
      },
      onHelloOk: (negotiated) => {
        caps = negotiated
        broadcastStatus()
        void pushBudgetToControlledTab(negotiated)
      },
    }, probeBridge, () => bridgeShouldRun(), async (shouldContinue) => {
      // A manually configured address stays pinned. Auto mode follows a Host
      // restart by querying the stable discovery endpoint again (#107).
      if (settings.bridgeUrl !== '') return undefined
      return await discoverBridge(shouldContinue)
    })
    bridge = client
    rpc = createRpc(client)
  }
  bridge.start(url, settings.token)
}

/**
 * Read one session's durable title from the Host. The group falls back to the
 * short session id when neither the projection nor the history has a title.
 */
async function lookUpSessionTitle(sessionId: string): Promise<string | undefined> {
  return await lookUpHistoryTitle(sessionId) ?? await lookUpProjectedTitle(sessionId)
}

type TitleProjection = { projections?: { values?: { title?: unknown } } }

function projectedSessionTitle(snapshot?: TitleProjection): string | undefined {
  const title = snapshot?.projections?.values?.title
  return typeof title === 'string' && title.trim() !== '' ? title : undefined
}

function gatewayValue<T>(envelope: unknown): T | undefined {
  const result = (envelope as { result?: { ok?: boolean; value?: T } } | null | undefined)?.result
  return result?.ok === true ? result.value : undefined
}

async function lookUpProjectedTitle(sessionId: string): Promise<string | undefined> {
  try {
    const listed = gatewayValue<{ items?: Array<TitleProjection & { sessionId?: unknown }> }>(
      await gatewayRpc('session.list', {}),
    )
    return projectedSessionTitle(listed?.items?.find((item) => item.sessionId === sessionId))
  } catch {
    return undefined
  }
}

/** The projection carries older titles even when the first message window omits the rename event. */
async function lookUpHistoryTitle(sessionId: string): Promise<string | undefined> {
  try {
    const history = gatewayValue<TitleProjection & { events?: unknown[] }>(
      await gatewayRpc('session.history', { sessionId, maxMessages: 1 }),
    )
    const title = projectedSessionTitle(history)
    if (title !== undefined) return title
    const events = Array.isArray(history?.events) ? history.events : []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const entry = events[index]
      if (typeof entry !== 'object' || entry === null) continue
      let event: unknown = (entry as { event?: unknown }).event ?? entry
      if (typeof event === 'object' && event !== null && (event as { type?: unknown }).type === 'event') {
        event = (event as { event?: unknown }).event
      }
      if (typeof event !== 'object' || event === null) continue
      const typed = event as { type?: unknown; data?: { title?: unknown } }
      if (typed.type !== 'session/title') continue
      const title = typed.data?.title
      if (typeof title === 'string' && title.trim() !== '') return title
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Gateway RPC with a helpful error when the bridge is down. */
async function gatewayRpc(method: string, payload: unknown): Promise<unknown> {
  if (rpc === null || bridge === null || !bridge.connected) {
    throw new Error(getUiLocale() === 'zh'
      ? '未连接 dsh（请检查设置中的地址与 token）'
      : 'dsh is not connected (check the bridge address and token in Settings)')
  }
  return rpc.request(method, payload)
}

// ---- Content script messages ----

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (typeof message !== 'object' || message === null) return
  if (sender.id !== chrome.runtime.id) return
  if (sender.tab?.id === undefined) return
  const type = (message as { type?: unknown }).type
  if (type === 'DSH_CONTENT_READY') {
    // navigation.ts also listens for this frame-ready announcement; only this
    // listener answers it, telling a fresh document whether to watch
    // selections. The revision lets a slow reply lose to a newer broadcast.
    sendResponse({
      selectionWatch: selectionWatchEnabled(sender.tab.windowId),
      selectionWatchEpoch: selectionWatchEpoch,
      selectionWatchRevision: selectionWatchRevision,
    })
    return
  }
  if (type !== 'DSH_SELECTION' || sender.tab === undefined) return
  recordSelection(sender.tab, sender.frameId ?? 0, (message as { selection?: unknown }).selection)
})

// ---- Panel ports ----

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'dsh-panel') return
  const wasIdle = panelPorts.size === 0
  const tabAffinityRebinds = new Map<string, {
    controller: AbortController
    timer: ReturnType<typeof setTimeout>
  }>()
  panelPorts.add(port)
  if (wasIdle) armBridgeKeepalive()
  void settingsReady.then(syncSelectionWatch)
  void settingsReady.then(() => {
    if (!panelPorts.has(port)) return
    if (bridge === null || bridge.state === 'stopped') return startBridge()
  })
  try { port.postMessage({ type: 'status', state: currentBridgeState(), caps }) } catch { /* port closed */ }
  void affinityReady.then(async () => {
    await syncActiveTab()
    try { port.postMessage({ type: 'tab-affinity', state: tabAffinity.snapshot() }) } catch { /* port closed */ }
  })
  port.onMessage.addListener((message: unknown) => {
    if (typeof message !== 'object' || message === null) return
    const msg = message as { type?: string }
    switch (msg.type) {
      case 'rpc': {
        const rpcMsg = message as { id: string; method: string; payload?: unknown }
        if ((rpcMsg.method === BRIDGE_SESSION_PURGE_METHOD || rpcMsg.method === 'workspace.archiveSession')
          && typeof rpcMsg.payload === 'object' && rpcMsg.payload !== null) {
          const targetSessionId = (rpcMsg.payload as { sessionId?: string }).sessionId
          if (typeof targetSessionId === 'string' && targetSessionId.trim() !== '') {
            sessionAdvancedPermissions.delete(targetSessionId)
            cancelPendingApprovals(targetSessionId)
            const tabToRemove = tabAffinity.removeSession(targetSessionId)
            if (tabToRemove?.tabId !== undefined && typeof chrome?.tabs?.remove === 'function') {
              chrome.tabs.remove(tabToRemove.tabId).catch(() => {})
            }
            persistTabAffinity()
            broadcastTabAffinity()
          }
        }
        const rpcSessionId = typeof rpcMsg.payload === 'object' && rpcMsg.payload !== null
          ? (rpcMsg.payload as { sessionId?: string }).sessionId
          : undefined
        const refresh = rpcSessionId === undefined
          ? Promise.resolve()
          : sessionSnapshotRefreshes.get(rpcSessionId) ?? Promise.resolve()
        const prepare = rpcMsg.method === 'session.prompt'
          ? Promise.resolve().then(async () => {
              await refresh
              if (rpcSessionId !== undefined && tabAffinity.getSessionTab(rpcSessionId) === undefined) {
                await ensureInitialTabBinding(rpcSessionId)
              }
              return rpcSessionId === undefined || tabAffinity.getSessionTab(rpcSessionId) !== undefined
            })
          : Promise.resolve(true)
        void prepare.then((ready) => {
          if (!ready) throw new Error('This session is not bound to a live browser tab')
          return gatewayRpc(rpcMsg.method, rpcMsg.payload)
        }).then(
          (result) => {
            try { port.postMessage({ type: 'rpc.result', id: rpcMsg.id, ok: true, result }) } catch { /* port closed */ }
          },
          (error: unknown) => {
            try {
              port.postMessage({
                type: 'rpc.result',
                id: rpcMsg.id,
                ok: false,
                error: {
                  code: error instanceof BridgeRpcError ? error.code : 'bridge-unavailable',
                  message: error instanceof Error ? error.message : String(error),
                },
              })
            } catch { /* port closed */ }
          },
        )
        break
      }
      case 'respond': {
        const response = message as { id?: unknown; rpcId?: unknown; result?: unknown }
        if (typeof response.id !== 'string' || typeof response.rpcId !== 'string' || !isRespondResult(response.result)) break
        const messages = responseMessages()
        interactionResponses.begin(
          port,
          response.id,
          () => bridge?.send({
            t: 'respond',
            id: response.id as string,
            rpcId: response.rpcId as string,
            result: response.result as RespondResult,
          }) === true,
          messages,
        )
        break
      }
      case 'settings': {
        const settingsMsg = message as { id?: unknown; settings: Partial<Settings> }
        const requestId = typeof settingsMsg.id === 'string' ? settingsMsg.id : undefined
        void settingsReady.then(async () => {
          try {
            const previousConnection = {
              bridgeUrl: settings.bridgeUrl,
              token: settings.token,
              autoConnect: settings.autoConnect,
            }
            await persistSettings(settingsMsg.settings)
            if (settings.autoFollowActiveTab) automaticallyFollowActiveTab()
            syncSelectionWatch()
            const connectionChanged = settings.bridgeUrl !== previousConnection.bridgeUrl
              || settings.token !== previousConnection.token
            const autoConnectChanged = settings.autoConnect !== previousConnection.autoConnect
            if (connectionChanged) {
              // Host switch: drop the old target before discovery/connection
              // starts, so the extension never holds two bridge slots.
              bridgeStartRevision += 1
              bridge?.stop()
              bridge = null
              rpc = null
              caps = null
              resetDiscoveryRetry()
              discoveryStatus = null
            }
            if (!settings.autoConnect) {
              // Turning auto-connect off cancels a pending blank-URL sweep.
              resetDiscoveryRetry()
              if (discoveryStatus !== null) {
                discoveryStatus = null
                broadcastStatus()
              }
            }
            const shouldRun = bridgeShouldRun()
            if (shouldRun) {
              // Start on a connection change, or when auto-connect was just
              // enabled and no bridge client exists yet. A panel-only session
              // with an existing client must not be restarted needlessly.
              if (connectionChanged || bridge === null) await startBridge()
              if (autoConnectActive()) armBridgeKeepalive()
              broadcastStatus()
            } else if (connectionChanged || autoConnectChanged) {
              bridgeStartRevision += 1
              bridge?.stop()
              bridge = null
              rpc = null
              caps = null
              resetDiscoveryRetry()
              discoveryStatus = null
              broadcastStatus()
              disarmBridgeKeepalive()
            }
            if (requestId !== undefined) {
              try { port.postMessage({ type: 'settings.result', id: requestId, ok: true }) } catch { /* port closed */ }
            }
          } catch (error: unknown) {
            if (requestId === undefined) return
            try {
              port.postMessage({
                type: 'settings.result',
                id: requestId,
                ok: false,
                error: { message: error instanceof Error ? error.message : String(error) },
              })
            } catch { /* port closed */ }
          }
        })
        break
      }
      case 'panel.window': {
        // The panel reports its own window; a side panel has no sender.tab.
        const registration = message as { windowId?: unknown }
        if (typeof registration.windowId !== 'number'
          || !Number.isInteger(registration.windowId)
          || registration.windowId < 0) break
        panelWindows.set(port, registration.windowId)
        syncSelectionWatch()
        try {
          port.postMessage({ type: 'selection', selection: selections.current(registration.windowId) })
        } catch { /* port closed */ }
        break
      }
      case 'selection.clear': {
        // The user sent, dismissed, or explicitly abandoned this window's
        // quote. A send/dismiss names the value it acted on so a newer capture
        // that arrived while work was in flight cannot be cleared by mistake.
        const windowId = panelWindows.get(port)
        if (windowId === undefined) break
        const request = message as { selection?: unknown }
        const expected = request.selection === undefined ? undefined : parsePageSelection(request.selection)
        if (expected === null) break
        const source = selections.source(windowId)
        const cleared = expected === undefined
          ? selections.clear(windowId)
          : selections.clearIfCurrent(windowId, expected)
        if (cleared && source !== null) resetSelectionDedupe([source])
        // Also repairs a panel that acted on a stale attachment.
        broadcastSelection(windowId)
        break
      }
      case 'session.title': {
        // The panel replays durable titles from session.history; live updates
        // arrive through the bridge event pump above.
        const titled = message as { sessionId?: unknown; title?: unknown }
        void sessionTabGroups.rememberTitle(
          typeof titled.sessionId === 'string' ? titled.sessionId : undefined,
          typeof titled.title === 'string' ? titled.title : undefined,
        )
        break
      }
      case 'session.active': {
        const session = message as { sessionId?: unknown; isNew?: boolean }
        recentSession.remember(session.sessionId)
        if (typeof session.sessionId === 'string' && session.sessionId.trim() !== '') {
          const sid = session.sessionId
          if (session.isNew === true) {
            sessionAdvancedPermissions.delete(sid)
            cancelPendingApprovals(sid)
          }
          if (session.isNew === true && tabAffinity.getSessionTab(sid) === undefined) {
            const bind = affinityReady.then(async () => {
              if (tabAffinity.getSessionTab(sid) !== undefined) return
              const dedicated = await createDedicatedTabForSession(sid, sid, true)
              if (dedicated === null) {
                if (sessionTabGroups.available) return
                const tab = await syncActiveTab()
                const summary = tab === undefined ? null : summarizeTab(tab)
                if (summary === null) throw new Error('No active tab is available to bind this session')
                if (tabAffinity.getSessionTab(sid) !== undefined) return
                tabAffinity.bindNewSession(sid, summary)
                resetTabSnapshot(summary.tabId)
                persistTabAffinity()
                broadcastTabAffinity()
              }
              await refreshSessionSnapshot(sid)
            }).catch(() => {})
            sessionSnapshotRefreshes.set(sid, bind)
            void bind.finally(() => {
              if (sessionSnapshotRefreshes.get(sid) === bind) sessionSnapshotRefreshes.delete(sid)
            })
          } else if (tabAffinity.focusSession(sid)) {
            const sTab = tabAffinity.getSessionTab(sid)
            if (sTab?.tabId !== undefined && typeof chrome?.tabs?.update === 'function') {
              void sessionTabGroups.containsTab(sTab.tabId).then((grouped) => {
                if (!grouped && tabAffinity.focusedSession() === sid && tabAffinity.getSessionTab(sid)?.tabId === sTab.tabId) {
                  return chrome.tabs.update(sTab.tabId, { active: true })
                }
              }).catch(() => {})
            }
            persistTabAffinity()
            broadcastTabAffinity()
          }
        }
        break
      }
      case 'approval.response': {
        const approval = message as { id?: unknown; decision?: unknown }
        if (typeof approval.id === 'string' && isApprovalDecision(approval.decision)) {
          approvals.respond(approval.id, approval.decision)
        }
        break
      }
      case 'tab-affinity.response': {
        const response = message as { revision?: unknown; decision?: unknown; sessionId?: unknown }
        if (typeof response.revision !== 'number' || !isTabAffinityDecision(response.decision)) break
        const sid = typeof response.sessionId === 'string' ? response.sessionId : undefined
        const decision = resolveTabAffinityResponse({
          revision: response.revision,
          decision: response.decision,
          sessionId: response.sessionId,
        }).catch(() => {})
        if (response.decision === 'follow' && sid !== undefined) {
          sessionSnapshotRefreshes.set(sid, decision)
          void decision.finally(() => {
            if (sessionSnapshotRefreshes.get(sid) === decision) sessionSnapshotRefreshes.delete(sid)
          })
        } else {
          void decision
        }
        break
      }
      case 'tab-affinity.rebind': {
        const request = message as { id?: unknown; sessionId?: unknown }
        if (typeof request.id !== 'string') break
        const requestId = request.id
        const rebindSessionId = typeof request.sessionId === 'string' ? request.sessionId : undefined
        if (tabAffinityRebinds.has(requestId)) break
        const controller = new AbortController()
        const timer = setTimeout(() => {
          controller.abort(new TabAffinityRebindError('timeout', getUiLocale() === 'zh'
            ? '绑定当前标签页超时，请重试'
            : 'Binding the current tab timed out. Try again.'))
        }, TAB_AFFINITY_REBIND_TIMEOUT_MS)
        tabAffinityRebinds.set(requestId, { controller, timer })
        void rebindTabAffinityToActive(controller.signal, rebindSessionId).then(
          () => {
            try { port.postMessage({ type: 'tab-affinity.rebind.result', id: requestId, ok: true }) } catch { /* port closed */ }
          },
          (error: unknown) => {
            try {
              port.postMessage({
                type: 'tab-affinity.rebind.result',
                id: requestId,
                ok: false,
                error: {
                  code: error instanceof TabAffinityRebindError ? error.code : 'no-active-tab',
                  message: error instanceof Error ? error.message : String(error),
                },
              })
            } catch { /* port closed */ }
          },
        ).finally(() => {
          const current = tabAffinityRebinds.get(requestId)
          if (current?.controller !== controller) return
          clearTimeout(current.timer)
          tabAffinityRebinds.delete(requestId)
        })
        break
      }
      case 'request-status':
        try {
          port.postMessage({ type: 'status', state: currentBridgeState(), caps })
          port.postMessage({ type: 'tab-affinity', state: tabAffinity.snapshot() })
          const statusWindowId = panelWindows.get(port)
          if (statusWindowId !== undefined) {
            port.postMessage({ type: 'selection', selection: selections.current(statusWindowId) })
          }
          for (const frame of transientEvents.replay()) port.postMessage({ type: 'event', frame })
          approvals.replay((request) => {
            port.postMessage({ type: 'approval.request', request })
            return true
          })
          void recentSession.ready.then(() => {
            try {
              port.postMessage({ type: 'session.resume-hint', sessionId: recentSession.current() })
            } catch { /* port closed */ }
          })
        } catch { /* port closed */ }
        break
    }
  })
  port.onDisconnect.addListener(() => {
    for (const operation of tabAffinityRebinds.values()) {
      clearTimeout(operation.timer)
      operation.controller.abort(new TabAffinityRebindError('cancelled', getUiLocale() === 'zh'
        ? '后台连接已断开，标签页绑定已取消'
        : 'The background connection was lost, so tab binding was cancelled'))
    }
    tabAffinityRebinds.clear()
    const panelWindowId = panelWindows.get(port)
    panelPorts.delete(port)
    interactionResponses.removePort(port)
    if (panelWindowId !== undefined && !hasPanelInWindow(panelWindowId)) {
      const source = selections.source(panelWindowId)
      if (selections.clear(panelWindowId) && source !== null) resetSelectionDedupe([source])
    }
    syncSelectionWatch()
    if (panelPorts.size === 0) {
      bridgeStartRevision += 1
      // Auto-connect keeps the reconnect loop alive with no panel. Otherwise a
      // disconnected client is suspended and a pending discovery sweep stops
      // until a panel or settings save resumes it.
      if (!autoConnectActive()) {
        bridge?.suspendReconnect()
        resetDiscoveryRetry()
        if (discoveryStatus !== null) {
          discoveryStatus = null
          broadcastStatus()
        }
      }
      sessionTrustedActionOrigins.clear()
      sessionAdvancedPermissions.clear()
      approvals.notifyPending()
      if (autoConnectActive()) armBridgeKeepalive()
      else if (bridge?.state !== 'connected') disarmBridgeKeepalive()
    }
  })
})

chrome.notifications.onClicked.addListener((notificationId) => {
  if (!notificationId.startsWith(APPROVAL_NOTIFICATION_PREFIX)) return
  const id = notificationId.slice(APPROVAL_NOTIFICATION_PREFIX.length)
  const windowId = approvals.windowId(id)
  if (windowId === undefined) return
  clearApprovalNotification(id)
  // Notification clicks are extension user gestures; both panel APIs require
  // the call to remain inside this handler.
  openAssistantPanel(windowId)
})

// ---- Tab affinity ----

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  void affinityReady.then(() => {
    const activationRevision = focusedWindow.acceptActivation(windowId)
    if (activationRevision === null) return
    // Mark the switch before awaiting metadata so an already-running trusted
    // action cannot slip through the handoff boundary.
    observeActiveSummary({ tabId, windowId, title: '', url: '' })
    return chrome.tabs.get(tabId).then((tab) => {
      if (focusedWindow.isCurrent(activationRevision)) observeActiveTab(tab)
    }).catch(() => {})
  })
})

chrome.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => {
  void affinityReady.then(() => {
    if (!tabAffinity.tracks(tabId)) return
    const summary = summarizeTab(tab)
    if (summary !== null && tabAffinity.observeTab(summary)) broadcastTabAffinity()
  })
})

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  // The old document is gone even though Chrome transfers the tab identity.
  broadcastSelections(selections.clearTab(removedTabId))
  void affinityReady.then(() => {
    // onReplaced is an identity swap (for example prerender activation), not
    // a close or user-visible switch. Transfer IDs synchronously before any
    // metadata lookup so tool resolution never observes the removed target.
    const affectedSessions = tabAffinity.sessionIdsForTab(removedTabId)
    if (!tabAffinity.replaceTab(removedTabId, addedTabId)) return
    for (const sid of affectedSessions) {
      activeFollowRefreshes.get(sid)?.abort()
      cancelPendingApprovals(sid)
    }
    resetTabSnapshot(removedTabId)
    resetTabSnapshot(addedTabId)
    persistTabAffinity()
    broadcastTabAffinity()
    return chrome.tabs.get(addedTabId).then((tab) => {
      const summary = summarizeTab(tab)
      if (summary !== null && tabAffinity.observeTab(summary)) broadcastTabAffinity()
    }).catch(() => {})
  })
})

chrome.tabs.onRemoved.addListener((tabId) => {
  broadcastSelections(selections.clearTab(tabId))
  void Promise.all([settingsReady, affinityReady]).then(() => {
    const affectedSessions = tabAffinity.sessionIdsForTab(tabId)
    if (!tabAffinity.removeTab(tabId)) return
    for (const sid of affectedSessions) {
      activeFollowRefreshes.get(sid)?.abort()
      cancelPendingApprovals(sid)
    }
    if (settings.autoFollowActiveTab) automaticallyFollowActiveTab()
    persistTabAffinity()
    broadcastTabAffinity()
  })
})

// A committed navigation replaces a document; a same-document history or
// fragment update does not, and must not drop a quote still on the screen.
// Matching the exact frame keeps an iframe's navigation from invalidating a
// quote taken from its parent page, and vice versa.
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  broadcastSelections(selections.clearTab(tabId, frameId))
})

// Ports are cleaned up by their own disconnect; only the window's quote is
// left behind when the whole window goes away.
chrome.windows.onRemoved.addListener((windowId) => {
  selections.clear(windowId)
})

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return
  focusedWindow.markFocused(windowId)
  void affinityReady.then(() => syncActiveTab(windowId))
})

// ---- Keepalive ----

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== BRIDGE_KEEPALIVE_ALARM) return
  if (autoConnectActive()) {
    // The WebSocket itself keeps the MV3 worker alive while connected. If the
    // worker restarted, the boot continuation reconnects. Do not reclaim the
    // slot after a 4000 replacement or a settings-driven stop here, and do not
    // duplicate a discovery sweep that already has a backoff timer pending.
    if (bridge === null && discoveryRetryTimer === undefined) {
      void settingsReady.then(() => startBridge())
    }
    return
  }
  if (panelPorts.size === 0) {
    if (bridge === null || bridge.state !== 'connected') disarmBridgeKeepalive()
    return
  }
  // `stopped` is intentionally terminal until an explicit panel reopen or
  // settings save. In particular, code 4000 means another browser owns the
  // single bridge slot and the keepalive must not reclaim it.
  if (bridge === null || bridge.state === 'reconnecting') {
    void settingsReady.then(() => startBridge())
  }
})

// ---- Boot ----

interface FirefoxSidebarAction {
  open(): Promise<void> | void
}

function openAssistantPanel(windowId?: number): void {
  if (import.meta.env.EXT_TARGET === 'firefox') {
    const sidebar = (chrome as unknown as { sidebarAction?: FirefoxSidebarAction }).sidebarAction
    if (sidebar === undefined) return
    void Promise.resolve(sidebar.open()).catch(() => {})
    return
  }
  if (windowId !== undefined) void chrome.sidePanel.open({ windowId }).catch(() => {})
}

// Open the side panel when the toolbar icon is clicked.
// Chrome 116+ uses chrome.sidePanel; Firefox has no sidePanel API, so the
// action click opens the sidebar via sidebarAction.open() (user gesture).
if (import.meta.env.EXT_TARGET === 'firefox') {
  chrome.action.onClicked.addListener(() => { openAssistantPanel() })
} else {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})
}

// Alarms survive some extension/service-worker restarts. Remove any stale
// schedule left by an older eager-connection build; onConnect or auto-connect
// re-arms it.
disarmBridgeKeepalive()

// Auto-connect is the default, including for a blank bridgeUrl (zero-config
// discovery of DSH 43189 or the standalone MCP host 43190). A panel that opens
// first wins the start race; startBridge's revision guard prevents a duplicate.
void settingsReady.then(async () => {
  if (!autoConnectActive()) return
  // Wait for the affinity restore before clearing the focus: otherwise a late
  // storage read could re-install a session id from a previous DSH connection.
  await affinityReady.catch(() => {})
  if (!autoConnectActive() || bridge !== null) return
  tabAffinity.restoreFocusedSession(null)
  armBridgeKeepalive()
  void startBridge()
})
