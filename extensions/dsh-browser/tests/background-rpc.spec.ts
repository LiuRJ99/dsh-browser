// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { BridgeClient } from '../src/background/bridge.ts'
import { BridgeRpcError, createRpc } from '../src/background/rpc.ts'

function fakeBridge(): {
  bridge: BridgeClient
  frames: Array<{ t: string; id?: string; [key: string]: unknown }>
} {
  const frames: Array<{ t: string; id?: string; [key: string]: unknown }> = []
  const bridge = {
    connected: true,
    sinks: { onFrame: vi.fn() },
    send: vi.fn((frame: { t: string; id?: string }) => {
      frames.push(frame)
      return true
    }),
  } as unknown as BridgeClient
  return { bridge, frames }
}

describe('background gateway RPC facade', () => {
  it('preserves the host-unavailable code for the panel fallback', async () => {
    const { bridge, frames } = fakeBridge()
    const rpc = createRpc(bridge)
    const pending = rpc.request('session.list', {})
    const request = frames[0]
    if (request?.id === undefined) throw new Error('rpc request was not sent')

    bridge.sinks.onFrame({
      t: 'rpc.result',
      id: request.id,
      ok: false,
      error: { code: 'host-unavailable', message: 'no gateway' },
    })

    const error = await pending.catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(BridgeRpcError)
    expect(error).toMatchObject({ code: 'host-unavailable', message: 'no gateway' })
  })

  it('reports bridge-unavailable before dispatch when the socket is down', async () => {
    const { bridge } = fakeBridge()
    Object.defineProperty(bridge, 'connected', { value: false })
    const rpc = createRpc(bridge)
    await expect(rpc.request('session.list', {})).rejects.toMatchObject({ code: 'bridge-unavailable' })
  })
})
