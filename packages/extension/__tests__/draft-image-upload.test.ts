import { describe, expect, it, vi } from 'vitest'
import { BilibiliAdapter, type RuntimeInterface } from '@wechatsync/core'
import { XiaohongshuAdapter } from '../src/adapters/platforms/xiaohongshu'

vi.unmock('@wechatsync/core')

const png = 'data:image/png;base64,iVBORw0KGgo='
const draft = { title: '测试', html: `<p>正文</p><img src="${png}">`, markdown: `![正文](${png})` }

describe('CLI 内嵌图片同步', () => {
  it('B 站独立上传走与草稿一致的请求头和正确的文件类型', async () => {
    const add = vi.fn().mockResolvedValue('rule')
    const remove = vi.fn()
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const form = init?.body as FormData
      expect(form.get('csrf')).toBe('session-csrf')
      expect(form.get('binary')).toMatchObject({ name: 'image.png', type: 'image/png' })
      expect(add).toHaveBeenCalledOnce()
      return Response.json({ code: 0, data: { url: '//i0.hdslb.com/bfs/image.png' } })
    })
    const adapter = new BilibiliAdapter()
    await adapter.init({
      fetch,
      getCookie: vi.fn().mockResolvedValue('session-csrf'),
      headerRules: { add, remove },
    } as unknown as RuntimeInterface)
    const file = await (await globalThis.fetch(png)).blob()
    await expect(adapter.uploadImage(file)).resolves.toBe('https://i0.hdslb.com/bfs/image.png')
    expect(remove).toHaveBeenCalledWith('rule')
  })

  it('B 站图片接口返回 HTML 时停止草稿保存并报告响应类型', async () => {
    const adapter = new BilibiliAdapter()
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('/nav?')) return Response.json({ code: 0, data: { isLogin: true, mid: 1 } })
      if (url.startsWith('data:')) return globalThis.fetch(url)
      if (url.endsWith('/upcover')) {
        return new Response('<!DOCTYPE html>', { status: 403, headers: { 'Content-Type': 'text/html' } })
      }
      throw new Error('Unexpected draft save')
    })
    await adapter.init({ fetch, getCookie: async () => 'test-token' } as unknown as RuntimeInterface)
    expect(await adapter.publish(draft)).toMatchObject({
      success: false,
      error: expect.stringContaining('B 站图片接口返回非 JSON 响应 (HTTP 403, text/html)'),
    })
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/addupdate'))).toBe(false)
  })

  it('小红书从页面取凭证，在后台上传 Blob，将 CDN 地址与文件 ID 写入草稿', async () => {
    const preview = 'https://ros-preview.xhscdn.com/spectrum/photo.png'
    const fileId = 'spectrum/photo.png'
    const executeScript = vi.fn(async (_id: number, _func: unknown, args: unknown[]) => {
      if (args.length === 0)
        return {
          permit: { token: 'test-token', uploadAddr: 'ros-upload.xiaohongshu.com', fileIds: [fileId] },
        }
      expect(args[0]).toMatchObject({
        content: {
          articleStore: {
            url2FileIdMap: { [preview]: fileId },
            richJson: { content: [{ type: 'image', attrs: { imgs: [{ src: preview }] } }] },
          },
        },
      })
      return true
    })
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === png) return globalThis.fetch(url)
      if (url.endsWith('/api/galaxy/user/info'))
        return Response.json({ success: true, data: { userId: '1' } })
      expect(url).toBe(`https://ros-upload.xiaohongshu.com/${fileId}`)
      expect(init).toMatchObject({ method: 'PUT', credentials: 'omit', redirect: 'error' })
      expect(init?.body).toMatchObject({ type: 'image/png' })
      expect(new Headers(init?.headers).get('Authorization')).toBe('test-token')
      return new Response(null, { headers: { 'x-ros-preview-url': preview } })
    })
    const adapter = new XiaohongshuAdapter()
    await adapter.init({
      fetch,
      tabs: {
        query: async () => [{ id: 1, url: adapter.meta.homepage }],
        waitForLoad: async () => {},
        executeScript,
      },
    } as unknown as RuntimeInterface)
    expect(await adapter.publish(draft)).toMatchObject({ success: true, draftOnly: true })
    expect(executeScript).toHaveBeenCalledTimes(2)
  })
})
