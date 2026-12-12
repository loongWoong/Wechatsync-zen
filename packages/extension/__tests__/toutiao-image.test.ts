import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeInterface } from '@wechatsync/core'
import { ToutiaoAdapter } from '../src/adapters/platforms/toutiao'

vi.unmock('@wechatsync/core')

const zhihuKey = 'https://pic4.zhimg.com/v2-cc49f130aaf7f3af6452e3a8f700b68c'
const toutiaoSource = 'https://p3-tt.byteimg.com/original/photo.jpg'
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function mockRuntime(
  source: (url: string) => Response,
  uploadedUri: (index: number) => string = index => `tos-cn-i-test/photo-${index}`,
) {
  const uploads: File[] = []
  const publish = vi.fn(async (_url: string, init: RequestInit) => {
    const fields = new URLSearchParams(String(init.body))
    const content = fields.get('content') || ''
    if (
      (content.match(/<img\b/g) || []).length !== (content.match(/web_uri="tos-cn-i-test\//g) || []).length
    ) {
      return { err_no: 1, message: '图片uri非法,请重新上传' }
    }
    return { err_no: 0, data: { pgc_id: 'draft-id' } }
  })
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/ttwid/check/')) {
      expect(init?.method).toBe('HEAD')
      return new Response(null, { headers: { 'x-ware-csrf-token': 'test-token' } })
    }
    if (url.includes('/spice/image?')) {
      expect(new Headers(init?.headers).get('x-secsdk-csrf-token')).toBe('test-token')
      uploads.push((init?.body as FormData).get('image') as File)
      const index = uploads.length
      return Response.json({
        code: 0,
        data: {
          image_url: `https://p3-tt.byteimg.com/uploaded/photo-${index}.png`,
          image_uri: uploadedUri(index),
          image_width: 100,
          image_height: 80,
        },
      })
    }
    expect(init?.credentials).toBe('omit')
    return source(url)
  })
  const runtime = {
    type: 'extension',
    fetch,
    tabs: {
      query: async () => [{ id: 1 }],
      waitForLoad: async () => {},
      executeScript: async (_id: number, _func: unknown, args: [string, RequestInit]) => publish(...args),
    },
  } as unknown as RuntimeInterface
  return { runtime, fetch, publish, uploads }
}

describe('头条正文图片', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('恢复知乎无扩展名的图片，重新上传头条 CDN 图片，给每张图写入返回的 URI', async () => {
    const { runtime, fetch, publish, uploads } = mockRuntime(url => {
      if (url === zhihuKey) return new Response(null, { status: 403 })
      if (url === `${zhihuKey}.jpg` || url === `${toutiaoSource}?size=2&source=old`) {
        return new Response(png, { headers: { 'Content-Type': 'application/octet-stream' } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    const adapter = new ToutiaoAdapter()
    await adapter.init(runtime)
    const progress = vi.fn()
    const result = await adapter.publish(
      {
        title: '测试',
        markdown: '',
        html: `<img src="${zhihuKey}"><div class="pgc-img"><img src = "${toutiaoSource}?size=2&amp;source=old" web_uri="old-uri"><p class="pgc-img-caption">图注</p></div><img src="${zhihuKey}">`,
      },
      { onImageProgress: progress },
    )
    expect(result).toMatchObject({ success: true, postId: 'draft-id', draftOnly: true })
    expect(uploads.map(file => [file.name, file.type])).toEqual([
      ['image.png', 'image/png'],
      ['image.png', 'image/png'],
    ])
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/ttwid/check/'))).toHaveLength(1)
    const content = new URLSearchParams(String(publish.mock.calls[0][1].body)).get('content') || ''
    expect(content.match(/web_uri="tos-cn-i-test\/photo-1"/g)).toHaveLength(2)
    expect(content).toContain('web_uri="tos-cn-i-test/photo-2"')
    expect(content).toContain('>图注</p>')
    expect(content).not.toContain('old-uri')
    expect(content).not.toContain(zhihuKey)
    expect(content.match(/class="pgc-img"/g)).toHaveLength(3)
    expect(progress.mock.calls).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ])
  })

  it('源图和可用格式地址都返回 403 时，告知失败位置并停止保存', async () => {
    const { runtime, fetch, publish } = mockRuntime(() => new Response(null, { status: 403 }))
    const adapter = new ToutiaoAdapter()
    await adapter.init(runtime)
    expect(
      await adapter.publish({ title: '测试', markdown: '', html: `<img src="${zhihuKey}">` }),
    ).toMatchObject({
      success: false,
      error: '头条正文第 1 张图片处理失败：图片下载失败：https://pic4.zhimg.com/v2-cc49f130aaf7f3af6452e3a8f700b68c.webp（HTTP 403）',
    })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      zhihuKey,
      `${zhihuKey}.jpg`,
      `${zhihuKey}.png`,
      `${zhihuKey}.webp`,
    ])
    expect(publish).not.toHaveBeenCalled()
  })

  it('上传接口漏传 URI 时不提交草稿', async () => {
    const { runtime, publish } = mockRuntime(
      () => new Response(png),
      () => ' ',
    )
    const adapter = new ToutiaoAdapter()
    await adapter.init(runtime)
    expect(
      await adapter.publish({ title: '测试', markdown: '', html: `<img src="${toutiaoSource}">` }),
    ).toMatchObject({
      success: false,
      error: '头条正文第 1 张图片处理失败：上传接口没有返回有效的图片地址和 URI',
    })
    expect(publish).not.toHaveBeenCalled()
  })

  it('将 WebP 转为 PNG 并按实际类型上传独立图片', async () => {
    const { runtime, uploads } = mockRuntime(() => {
      throw new Error('No download expected')
    })
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 10, height: 10, close: vi.fn() })),
    )
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return { drawImage: vi.fn() }
        }
        async convertToBlob() {
          return new Blob([png], { type: 'image/png' })
        }
      },
    )
    const adapter = new ToutiaoAdapter()
    await adapter.init(runtime)
    await expect(
      adapter.uploadImage(new Blob(['RIFFxxxxWEBP'], { type: 'application/octet-stream' })),
    ).resolves.toBe('https://p3-tt.byteimg.com/uploaded/photo-1.png')
    expect(uploads[0]).toMatchObject({ name: 'image.png', type: 'image/png' })
  })
})
