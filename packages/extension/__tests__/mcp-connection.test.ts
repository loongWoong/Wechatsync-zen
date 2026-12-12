import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mcpClient, startMcpClient, stopMcpClient } from '../src/mcp/client'

vi.mock('../src/adapters', () => ({
  checkAllPlatformsAuth: vi.fn(),
  checkPlatformAuth: vi.fn(),
  getAdapter: vi.fn(),
}))
vi.mock('../src/background/sync-service', () => ({ performSync: vi.fn() }))

class MockWebSocket {
  static OPEN = 1
  static openedUrls: string[] = []

  readyState = MockWebSocket.OPEN
  onclose: (() => void) | null = null

  constructor(url: string) {
    MockWebSocket.openedUrls.push(url)
  }

  close() {
    this.readyState = 3
    this.onclose?.()
  }
}

const primaryStatus = () => Response.json({ connected: false, mode: 'primary' })

describe('MCP 本地桥接连接', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)
    MockWebSocket.openedUrls = []
    mcpClient.setServerUrl('')
    mcpClient.setActivelyWatched(false)
  })

  afterEach(() => {
    stopMcpClient()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('本地服务未启动时仅探测状态，服务上线后自动连接', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(primaryStatus())
    vi.stubGlobal('fetch', fetch)
    startMcpClient()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:9528/status',
      expect.objectContaining({ credentials: 'omit' }),
    )
    expect(MockWebSocket.openedUrls).toEqual([])

    startMcpClient()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.openedUrls).toEqual(['ws://localhost:9527'])
    expect(mcpClient.isConnected()).toBe(true)
  })

  it('重复启动时复用正在进行的探测，停用后忽略探测结果', async () => {
    let finish!: (response: Response) => void
    const fetch = vi.fn(
      () =>
        new Promise<Response>(resolve => {
          finish = resolve
        }),
    )
    vi.stubGlobal('fetch', fetch)
    startMcpClient()
    startMcpClient()
    expect(fetch).toHaveBeenCalledTimes(1)
    stopMcpClient()
    finish(primaryStatus())
    await vi.advanceTimersByTimeAsync(25000)
    expect(MockWebSocket.openedUrls).toEqual([])
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('配置自定义桥接地址时直接连接，停用状态下改地址不连接', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    mcpClient.setServerUrl('wss://bridge.example/socket')
    mcpClient.setActivelyWatched(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(MockWebSocket.openedUrls).toEqual([])

    startMcpClient()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).not.toHaveBeenCalled()
    expect(MockWebSocket.openedUrls).toEqual(['wss://bridge.example/socket'])
  })

  it('状态端口返回其他服务的响应时不打开 WebSocket', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ status: 'ok' })))
    startMcpClient()
    await vi.advanceTimersByTimeAsync(0)
    expect(MockWebSocket.openedUrls).toEqual([])
  })
})
