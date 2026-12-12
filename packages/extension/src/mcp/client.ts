/**
 * MCP WebSocket Client - 连接 MCP Server
 */
import {
  checkAllPlatformsAuth,
  checkPlatformAuth,
  getAdapter,
} from '../adapters'
import { markdownToHtml } from '@wechatsync/core'
import { createLogger } from '../lib/logger'
import { performSync } from '../background/sync-service'

const logger = createLogger('MCPClient')

// 消息类型
interface RequestMessage {
  id: string
  method: string
  token?: string  // 安全验证 token
  params?: Record<string, unknown>
}

interface ResponseMessage {
  id: string
  result?: unknown
  error?: {
    code: number
    message: string
  }
}

// 分片上传会话
interface PendingUpload {
  chunks: Map<number, string>  // chunkIndex -> data
  totalChunks: number
  mimeType: string
  platform: string
  createdAt: number
  timeoutId: ReturnType<typeof setTimeout>
}

const DEFAULT_BRIDGE_PORT = 9527
const DEFAULT_SERVER_URL = `ws://localhost:${DEFAULT_BRIDGE_PORT}`
const BRIDGE_PROBE_TIMEOUT = 1500

class McpClient {
  private ws: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private serverUrl = DEFAULT_SERVER_URL
  private enabled = false
  private bridgeProbe: AbortController | null = null

  // 安全验证 token
  private token: string | null = null

  // 温热/冷却双阶段重连配置
  private reconnectAttempts = 0
  private lastConnectedAt = 0 // 上次成功连接的时间戳
  private activelyWatched = false // 用户正在查看设置页
  private readonly WARM_WINDOW = 2 * 60 * 1000 // 连接建立后 2 分钟内视为温热
  // 温热阶段：刚断开，快速重连（CLI/MCP 重启时秒连）
  private readonly warmMinInterval = 500   // 500ms
  private readonly warmMaxInterval = 5000  // 5s 封顶
  // 冷却阶段：服务端长时间未启动时放慢探测。原来 3s 封顶会让控制台被
  // "WebSocket connection failed" 刷屏；这里退避到 15s，仍小于 CLI 默认
  // 30s 的连接等待时间，保证 `wechatsync sync` 不会因退避而过期
  private readonly coldMinInterval = 1000  // 1s
  private readonly coldMaxInterval = 15000  // 15s 封顶

  // 分片上传管理
  private pendingUploads = new Map<string, PendingUpload>()
  private readonly UPLOAD_TIMEOUT = 60000  // 60 秒超时
  private readonly MAX_CONCURRENT_UPLOADS = 5  // 最大并发上传数

  /**
   * 设置安全验证 token
   */
  setToken(token: string): void {
    this.token = token
    logger.debug('Token set')
  }

  /**
   * 清除 token
   */
  clearToken(): void {
    this.token = null
  }

  /**
   * 设置服务器地址（支持远程桥接）
   */
  setServerUrl(url: string): void {
    const serverUrl = url || DEFAULT_SERVER_URL
    if (this.serverUrl === serverUrl) return
    const reconnect = this.enabled
    this.disconnect()
    this.serverUrl = serverUrl
    logger.debug(`Server URL set to ${this.serverUrl}`)
    if (reconnect) this.start()
  }

  /**
   * 获取当前服务器地址
   */
  getServerUrl(): string {
    return this.serverUrl
  }

  start(): void {
    this.enabled = true
    void this.connect()
  }

  private async probeLocalBridge(): Promise<boolean> {
    const url = new URL(this.serverUrl)
    const isDefaultLocalBridge = url.protocol === 'ws:' && Number(url.port) === DEFAULT_BRIDGE_PORT && url.pathname === '/' &&
      !url.search && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (!isDefaultLocalBridge) return true

    const controller = new AbortController()
    this.bridgeProbe = controller
    const timeout = setTimeout(() => controller.abort(), BRIDGE_PROBE_TIMEOUT)
    try {
      const response = await fetch(`http://${url.hostname}:${DEFAULT_BRIDGE_PORT + 1}/status`, {
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      })
      if (!response.ok) return false
      const status = await response.json()
      return status?.mode === 'primary' && typeof status.connected === 'boolean'
    } catch {
      return false
    } finally {
      clearTimeout(timeout)
    }
  }

  private async connect(): Promise<void> {
    if (!this.enabled || this.ws || this.bridgeProbe || this.reconnectTimer) return

    const serverUrl = this.serverUrl
    const ready = this.probeLocalBridge()
    const probe = this.bridgeProbe
    try {
      const available = await ready
      if (!this.enabled || serverUrl !== this.serverUrl || this.bridgeProbe !== probe || this.ws) return
      this.bridgeProbe = null
      if (!available) {
        this.scheduleReconnect()
        return
      }

      const ws = new WebSocket(serverUrl)
      this.ws = ws
      ws.onopen = () => {
        this.reconnectAttempts = 0
        this.lastConnectedAt = Date.now()
        logger.debug('Connected to MCP Server')
      }
      ws.onmessage = event => this.handleMessage(event.data)
      ws.onclose = () => {
        if (this.ws !== ws) return
        this.ws = null
        this.scheduleReconnect()
      }
      ws.onerror = () => logger.debug('Connection error')
    } catch (error) {
      if (!this.enabled || serverUrl !== this.serverUrl) return
      this.bridgeProbe = null
      logger.debug('Connection failed:', error)
      this.scheduleReconnect()
    }
  }

  disconnect(): void {
    this.enabled = false
    this.reconnectAttempts = 0
    this.lastConnectedAt = 0
    this.bridgeProbe?.abort()
    this.bridgeProbe = null
    this.clearReconnectTimer()
    if (this.ws) {
      this.ws.onopen = null
      this.ws.onmessage = null
      this.ws.onclose = null
      this.ws.onerror = null
      this.ws.close()
      this.ws = null
    }
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private scheduleReconnect(): void {
    if (!this.enabled || this.reconnectTimer) return
    const isWarm = this.activelyWatched
      || (this.lastConnectedAt > 0 && Date.now() - this.lastConnectedAt < this.WARM_WINDOW)
    const min = isWarm ? this.warmMinInterval : this.coldMinInterval
    const max = isWarm ? this.warmMaxInterval : this.coldMaxInterval
    const interval = Math.min(min * Math.pow(2, this.reconnectAttempts++), max)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, interval)
  }

  setActivelyWatched(active: boolean): void {
    const becameActive = active && !this.activelyWatched
    this.activelyWatched = active
    if (becameActive && this.enabled && !this.isConnected()) {
      this.reconnectAttempts = 0
      this.clearReconnectTimer()
      void this.connect()
    }
  }

  /**
   * 处理来自 MCP Server 的请求
   */
  private async handleMessage(data: string): Promise<void> {
    try {
      const message: RequestMessage = JSON.parse(data)
      logger.debug('Received:', message.method)

      let result: unknown
      let error: { code: number; message: string } | undefined

      // 心跳探针免鉴权快速响应（用于保活 MV3 Service Worker 与诊断连接状态，不返回敏感数据）
      if (message.method === 'ping') {
        this.ws?.send(JSON.stringify({
          id: message.id,
          result: {
            pong: true,
            version: chrome.runtime.getManifest().version,
            tokenValid: Boolean(this.token && message.token === this.token),
          },
        }))
        return
      }

      // Token 验证
      if (!this.token) {
        error = {
          code: 401,
          message: 'MCP token not configured',
        }
      } else if (message.token !== this.token) {
        logger.warn('Invalid token received')
        error = {
          code: 403,
          message: 'Invalid or missing token',
        }
      } else {
        try {
          result = await this.handleMethod(message.method, message.params)
        } catch (e) {
          error = {
            code: -1,
            message: (e as Error).message,
          }
        }
      }

      const response: ResponseMessage = {
        id: message.id,
        result,
        error,
      }

      this.ws?.send(JSON.stringify(response))
    } catch (error) {
      logger.error('Failed to handle message:', error)
    }
  }

  /**
   * 处理具体方法调用
   */
  private async handleMethod(
    method: string,
    params?: Record<string, unknown>
  ): Promise<unknown> {
    switch (method) {
      case 'listPlatforms': {
        const forceRefresh = (params?.forceRefresh as boolean) ?? false
        return await checkAllPlatformsAuth(forceRefresh)
      }

      case 'checkAuth': {
        const platform = params?.platform as string
        if (!platform) throw new Error('Missing platform parameter')
        return await checkPlatformAuth(platform)
      }

      case 'syncArticle': {
        const platforms = params?.platforms as string[]
        const articleData = params?.article as {
          title: string
          content?: string
          markdown?: string
          cover?: string
        }

        if (!platforms?.length) throw new Error('Missing platforms parameter')
        if (!articleData?.title) throw new Error('Missing article title')
        if (!articleData?.markdown && !articleData?.content) {
          throw new Error('Missing article content (markdown or content required)')
        }

        // 优先使用 markdown，转换为 HTML
        let htmlContent = articleData.content || ''
        const markdown = articleData.markdown || ''

        if (markdown) {
          try {
            htmlContent = markdownToHtml(markdown)
          } catch (e) {
            logger.error('Markdown conversion failed:', e)
            // 如果转换失败，使用简单的换行处理
            htmlContent = markdown.replace(/\n/g, '<br>')
          }
        }

        const article = {
          title: articleData.title,
          content: htmlContent,
          html: htmlContent,
          markdown: markdown,
          cover: articleData.cover,
        }

        // 使用 sync-service 进行同步（支持 DSL 平台 + CMS 账户、历史记录、状态保存）
        const syncSource = typeof params?.source === 'string' && params.source ? params.source : 'mcp'
        const { results, syncId } = await performSync(
          article,
          platforms,
          { source: syncSource }
        )

        return { results, syncId }
      }

      case 'extractArticle': {
        // 从当前活动 tab 提取文章（通过 content script 消息通道）
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
        if (!tabs[0]?.id) throw new Error('No active tab found')
        const tabId = tabs[0].id

        try {
          const response = await chrome.tabs.sendMessage(tabId, { type: 'EXTRACT_ARTICLE' })
          return response?.article || null
        } catch {
          // content script 未加载，尝试注入后重试
          await chrome.scripting.executeScript({
            target: { tabId },
            files: ['reader.js', 'Readability.js'],
          })
          // 注入 extractor content script
          const manifest = chrome.runtime.getManifest()
          const extractorScript = manifest.content_scripts
            ?.flatMap(cs => cs.js || [])
            .find(js => js.includes('extractor'))
          if (extractorScript) {
            await chrome.scripting.executeScript({
              target: { tabId },
              files: [extractorScript],
            })
          }
          const response = await chrome.tabs.sendMessage(tabId, { type: 'EXTRACT_ARTICLE' })
          return response?.article || null
        }
      }

      case 'uploadImage': {
        const imageData = params?.imageData as string
        const mimeType = params?.mimeType as string
        const platform = (params?.platform as string) || 'weibo'

        if (!imageData) throw new Error('Missing imageData parameter')
        if (!mimeType) throw new Error('Missing mimeType parameter')

        return await this.performImageUpload(imageData, mimeType, platform)
      }

      // 分片上传：开始会话
      case 'uploadImage:start': {
        const uploadId = params?.uploadId as string
        const totalChunks = params?.totalChunks as number
        const mimeType = params?.mimeType as string
        const platform = (params?.platform as string) || 'weibo'

        if (!uploadId) throw new Error('Missing uploadId')
        if (!totalChunks) throw new Error('Missing totalChunks')
        if (!mimeType) throw new Error('Missing mimeType')

        // 检查并发上传数
        if (this.pendingUploads.size >= this.MAX_CONCURRENT_UPLOADS) {
          throw new Error(`Too many concurrent uploads (max: ${this.MAX_CONCURRENT_UPLOADS})`)
        }

        // 设置超时清理
        const timeoutId = setTimeout(() => {
          this.cleanupUpload(uploadId, 'timeout')
        }, this.UPLOAD_TIMEOUT)

        // 创建上传会话
        this.pendingUploads.set(uploadId, {
          chunks: new Map(),
          totalChunks,
          mimeType,
          platform,
          createdAt: Date.now(),
          timeoutId,
        })

        logger.debug(`Chunked upload started: ${uploadId}, ${totalChunks} chunks`)
        return { success: true }
      }

      // 分片上传：接收分片
      case 'uploadImage:chunk': {
        const uploadId = params?.uploadId as string
        const chunkIndex = params?.chunkIndex as number
        const data = params?.data as string

        if (!uploadId) throw new Error('Missing uploadId')
        if (chunkIndex === undefined) throw new Error('Missing chunkIndex')
        if (!data) throw new Error('Missing chunk data')

        const upload = this.pendingUploads.get(uploadId)
        if (!upload) {
          throw new Error(`Upload session not found: ${uploadId}`)
        }

        // 存储分片
        upload.chunks.set(chunkIndex, data)
        logger.debug(`Chunk received: ${uploadId} [${chunkIndex + 1}/${upload.totalChunks}]`)

        return { success: true, received: upload.chunks.size, total: upload.totalChunks }
      }

      // 分片上传：完成并上传
      case 'uploadImage:complete': {
        const uploadId = params?.uploadId as string

        if (!uploadId) throw new Error('Missing uploadId')

        const upload = this.pendingUploads.get(uploadId)
        if (!upload) {
          throw new Error(`Upload session not found: ${uploadId}`)
        }

        // 检查是否所有分片都已接收
        if (upload.chunks.size !== upload.totalChunks) {
          throw new Error(`Incomplete upload: received ${upload.chunks.size}/${upload.totalChunks} chunks`)
        }

        // 合并分片
        const sortedChunks: string[] = []
        for (let i = 0; i < upload.totalChunks; i++) {
          const chunk = upload.chunks.get(i)
          if (!chunk) {
            throw new Error(`Missing chunk ${i}`)
          }
          sortedChunks.push(chunk)
        }
        const imageData = sortedChunks.join('')

        logger.debug(`Chunks merged: ${uploadId}, total size: ${imageData.length}`)

        // 清理会话
        this.cleanupUpload(uploadId, 'completed')

        // 执行实际上传
        return await this.performImageUpload(imageData, upload.mimeType, upload.platform)
      }

      default:
        throw new Error(`Unknown method: ${method}`)
    }
  }

  /**
   * 执行图片上传
   * 将 base64 转为 Blob，使用统一的 uploadImage 方法
   */
  private async performImageUpload(
    imageData: string,
    mimeType: string,
    platform: string
  ): Promise<{ url: string; platform: string }> {
    // 获取适配器
    const adapter = await getAdapter(platform)
    if (!adapter) {
      throw new Error(`Platform not found: ${platform}`)
    }

    // 检查适配器是否支持图片上传
    if (typeof adapter.uploadImage !== 'function') {
      throw new Error(`Platform ${platform} does not support image upload`)
    }

    // base64 转 Blob
    const binaryStr = atob(imageData)
    const bytes = new Uint8Array(binaryStr.length)
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i)
    }
    const blob = new Blob([bytes], { type: mimeType })

    // 调用统一的 uploadImage 接口
    const url = await adapter.uploadImage(blob)
    return { url, platform }
  }

  /**
   * 清理上传会话
   */
  private cleanupUpload(uploadId: string, reason: 'completed' | 'timeout' | 'error'): void {
    const upload = this.pendingUploads.get(uploadId)
    if (upload) {
      clearTimeout(upload.timeoutId)
      // 清理 chunks 以释放内存
      upload.chunks.clear()
      this.pendingUploads.delete(uploadId)
      logger.debug(`Upload cleanup: ${uploadId} (${reason})`)
    }
  }
}

// 单例
export const mcpClient = new McpClient()

// 启动连接（在 background 中调用）
export function startMcpClient(): void {
  mcpClient.start()
}

// 停止连接
export function stopMcpClient(): void {
  mcpClient.disconnect()
}

// 获取连接状态
export function getMcpStatus(): { connected: boolean; serverUrl: string } {
  return {
    connected: mcpClient.isConnected(),
    serverUrl: mcpClient.getServerUrl(),
  }
}
