import { CodeAdapter, type HeaderRule } from '@wechatsync/core'
import type { RuntimeInterface } from '@wechatsync/core'

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function sameSiteHeaders(
  referer: string,
  hostname = new URL(referer).hostname,
): Omit<HeaderRule, 'id'> {
  return {
    urlFilter: `||${hostname}/`,
    headers: { Origin: new URL(referer).origin, Referer: referer },
    resourceTypes: ['xmlhttprequest'],
  }
}

export abstract class BrowserAdapter extends CodeAdapter {
  protected override async withHeaderRules<T>(
    rules: Omit<HeaderRule, 'id'>[],
    action: () => Promise<T>,
  ): Promise<T> {
    const manager = this.runtime.headerRules
    if (!manager) return action()

    const ids: string[] = []
    try {
      for (const rule of rules) ids.push(await manager.add(rule))
      return await action()
    } finally {
      await Promise.all(ids.map(id => manager.remove(id)))
    }
  }

  protected async downloadImage(src: string): Promise<Blob> {
    const url = src.startsWith('//') ? `https:${src}` : src
    // 本地相对路径（如 assets/cover.png）在 Service Worker 里 fetch 会抛
    // "Failed to fetch"，这里给出可定位的错误，而不是让用户看浏览器原生报错。
    if (!/^(https?:|data:)/i.test(url)) {
      throw new Error(`图片未上传成功：${src}（请在同步前把本地图片转存为可访问的 URL）`)
    }
    // data URI 可能很长，错误信息里只标记为内嵌图片
    const label = url.startsWith('data:') ? '内嵌图片' : url
    let response: Response
    try {
      response = await this.runtime.fetch(url, { credentials: 'omit' })
    } catch (error) {
      throw new Error(`图片下载失败：${label}（${errorMessage(error)}）`)
    }
    if (!response.ok) throw new Error(`图片下载失败：${label}（HTTP ${response.status}）`)
    return response.blob()
  }

  protected override async blobToDataUri(blob: Blob): Promise<string> {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let binary = ''
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
    }
    return `data:${blob.type || 'image/jpeg'};base64,${btoa(binary)}`
  }

  protected async platformTab(
    url = this.meta.homepage,
    requireEditor = false,
  ): Promise<{ tabs: NonNullable<RuntimeInterface['tabs']>; id: number }> {
    const tabs = this.runtime.tabs
    if (!tabs) throw new Error(`${this.meta.name}需要浏览器标签页支持`)
    const editor = new URL(url)
    const openTabs = await tabs.query(`${editor.origin}/*`)
    const matchingEditor = openTabs.find(tab => {
      if (!tab.url) return false
      const current = new URL(tab.url)
      return (
        current.pathname === editor.pathname &&
        Array.from(editor.searchParams).every(([key, value]) => current.searchParams.get(key) === value)
      )
    })
    const tab = matchingEditor ?? (requireEditor ? undefined : openTabs[0]) ?? (await tabs.create(url, false))
    await tabs.waitForLoad(tab.id)
    return { tabs, id: tab.id }
  }

  protected async fetchInTab<T>(url: string, init: RequestInit, page?: string): Promise<T> {
    const { tabs, id } = await this.platformTab(page)
    const result = await tabs.executeScript<T, [string, RequestInit]>(
      id,
      async (endpoint: string, request: RequestInit) => {
        if (location.origin !== new URL(endpoint).origin) throw new Error('请先登录并打开创作者页面')
        const response = await fetch(endpoint, { ...request, credentials: 'include' })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      },
      [url, init],
    )
    if (result == null) throw new Error(`${this.meta.name}创作者页面未返回结果`)
    return result
  }
}
