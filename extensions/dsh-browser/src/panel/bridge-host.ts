/**
 * Bridge host presets for the settings view.
 *
 * `dsh` is the existing zero-config mode (blank bridgeUrl + side-panel
 * triggered discovery). `mcp` is the standalone dsh-browser-mcp default.
 * Anything else is a custom address.
 */

/** Default standalone MCP host address. */
export const MCP_BRIDGE_URL = 'ws://127.0.0.1:43190/ext/bridge'

/** The three settings presets. */
export type BridgeHostMode = 'dsh' | 'mcp' | 'custom'

/**
 * Detect which preset an existing bridgeUrl belongs to.
 * @param value - stored bridge address.
 * @returns dsh for a blank address, mcp for the standalone default, else custom.
 */
export function bridgeHostMode(value: string): BridgeHostMode {
  const trimmed = value.trim()
  if (trimmed === '') return 'dsh'
  try {
    const url = new URL(trimmed)
    if (url.protocol === 'ws:'
      && url.hostname === '127.0.0.1'
      && url.port === '43190'
      && (url.pathname === '' || url.pathname === '/' || url.pathname === '/ext/bridge')
      && url.search === ''
      && url.hash === ''
      && url.username === ''
      && url.password === '') {
      return 'mcp'
    }
  } catch {
    // A malformed address is a custom value; the input remains editable.
  }
  return 'custom'
}

/** Settings fields affected by a host preset change. */
export interface BridgeHostSelection {
  bridgeUrl: string
  autoConnect: boolean
}

/**
 * Apply one preset's address to the draft. All presets preserve the user's
 * current auto-connect choice; selecting a host never enables it implicitly.
 * @param mode - selected preset.
 * @param current - current bridgeUrl/autoConnect.
 * @returns the address and the unchanged auto-connect choice.
 */
export function bridgeHostSelection(
  mode: BridgeHostMode,
  current: { bridgeUrl: string; autoConnect: boolean },
): BridgeHostSelection {
  if (mode === 'dsh') return { bridgeUrl: '', autoConnect: current.autoConnect }
  if (mode === 'mcp') return { bridgeUrl: MCP_BRIDGE_URL, autoConnect: current.autoConnect }
  return { bridgeUrl: current.bridgeUrl, autoConnect: current.autoConnect }
}
