// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  MCP_BRIDGE_URL,
  bridgeHostMode,
  bridgeHostSelection,
} from '../src/panel/bridge-host.ts'

describe('bridge host presets', () => {
  it('maps a blank address to the DSH auto-discovery preset', () => {
    expect(bridgeHostMode('')).toBe('dsh')
    expect(bridgeHostMode('   ')).toBe('dsh')
  })

  it('recognizes the standalone MCP default with and without the path', () => {
    expect(bridgeHostMode(MCP_BRIDGE_URL)).toBe('mcp')
    expect(bridgeHostMode('ws://127.0.0.1:43190')).toBe('mcp')
    expect(bridgeHostMode('ws://127.0.0.1:43190/')).toBe('mcp')
  })

  it('treats other addresses as custom', () => {
    expect(bridgeHostMode('ws://127.0.0.1:43191/ext/bridge')).toBe('custom')
    expect(bridgeHostMode('ws://127.0.0.1:43190/ext/bridge?token=x')).toBe('custom')
    expect(bridgeHostMode('wss://127.0.0.1:43190/ext/bridge')).toBe('custom')
    expect(bridgeHostMode('ws://localhost:43190/ext/bridge')).toBe('custom')
    expect(bridgeHostMode('not a url')).toBe('custom')
  })

  it('restores the blank DSH address without overriding auto-connect', () => {
    expect(bridgeHostSelection('dsh', {
      bridgeUrl: MCP_BRIDGE_URL,
      autoConnect: true,
    })).toEqual({ bridgeUrl: '', autoConnect: true })
    expect(bridgeHostSelection('dsh', {
      bridgeUrl: MCP_BRIDGE_URL,
      autoConnect: false,
    })).toEqual({ bridgeUrl: '', autoConnect: false })
  })

  it('fills the MCP address without changing auto-connect', () => {
    expect(bridgeHostSelection('mcp', {
      bridgeUrl: '',
      autoConnect: false,
    })).toEqual({ bridgeUrl: MCP_BRIDGE_URL, autoConnect: false })
    expect(bridgeHostSelection('mcp', {
      bridgeUrl: '',
      autoConnect: true,
    })).toEqual({ bridgeUrl: MCP_BRIDGE_URL, autoConnect: true })
  })

  it('leaves custom values untouched', () => {
    const current = { bridgeUrl: 'ws://127.0.0.1:9000/ext/bridge', autoConnect: true }
    expect(bridgeHostSelection('custom', current)).toEqual(current)
  })

  it('changing a preset only produces draft fields', () => {
    expect(bridgeHostSelection('mcp', { bridgeUrl: '', autoConnect: false })).toEqual({
      bridgeUrl: MCP_BRIDGE_URL,
      autoConnect: false,
    })
    expect(bridgeHostSelection('dsh', { bridgeUrl: MCP_BRIDGE_URL, autoConnect: true })).toEqual({
      bridgeUrl: '',
      autoConnect: true,
    })
  })
})
