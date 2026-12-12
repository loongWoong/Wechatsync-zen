/**
 * postMessage 安全解析工具
 *
 * 宿主页面的第三方脚本也会往 window 上 postMessage（例如头条/抖音页面的
 * "[tea-sdk]ready"），如果直接 JSON.parse(event.data) 就会不断抛
 * SyntaxError: Unexpected end of JSON input。
 * 这里统一做「只解析疑似 JSON 对象」+「来源校验」，避免误解析和误处理。
 */

export interface ExtensionMessage {
  type?: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any
}

/**
 * 安全解析 postMessage 数据。
 * 非 JSON 文本（页面脚本日志、空字符串等）返回 null，不抛异常。
 */
export function parseExtensionMessage(event: MessageEvent): ExtensionMessage | null {
  const raw: unknown = event.data

  if (typeof raw === 'string') {
    const text = raw.trim()
    // 只处理 JSON 对象文本；普通日志文本直接忽略
    if (!text.startsWith('{')) return null
    try {
      const parsed: unknown = JSON.parse(text)
      return parsed !== null && typeof parsed === 'object' ? (parsed as ExtensionMessage) : null
    } catch {
      return null
    }
  }

  return raw !== null && typeof raw === 'object' ? (raw as ExtensionMessage) : null
}

/**
 * 判断消息是否来自我们自己的扩展 iframe。
 * 扩展页面运行在 chrome-extension:// 源，宿主页面脚本伪造不了 event.origin。
 */
export function isFromExtensionFrame(
  event: MessageEvent,
  frame: HTMLIFrameElement | null
): boolean {
  if (!frame?.contentWindow) return false
  if (event.source === frame.contentWindow) return true

  try {
    // chrome.runtime.getURL('') => chrome-extension://<id>/，去掉末尾斜杠即为 origin
    return event.origin === chrome.runtime.getURL('').replace(/\/$/, '')
  } catch {
    return false
  }
}

/**
 * 判断消息是否来自父窗口（扩展 iframe 内使用）。
 */
export function isFromParentWindow(event: MessageEvent): boolean {
  try {
    return window.parent !== window && event.source === window.parent
  } catch {
    return false
  }
}
