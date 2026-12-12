import type { RuntimeInterface } from '@wechatsync/core'
import { describe, expect, it, vi } from 'vitest'
import { getAdapter, getAllPlatformMetas, getPlatformPreprocessConfig } from '../src/adapters'

vi.unmock('@wechatsync/core')

const article = { title: '测试标题', html: '<p>测试正文</p>', markdown: '# 测试正文' }
const adapters = [
  'dayu',
  'douyin',
  'jianshu',
  'netease',
  'smzdm',
  'sohufocus',
  'toutiao',
  'x',
  'xiaohongshu',
  'yidian',
] as const

type Platform = (typeof adapters)[number]
type RequestCheck = (url: string, init?: RequestInit) => Response

const json = (body: unknown) => Response.json(body)
const form = (init?: RequestInit) => new URLSearchParams(String(init?.body))
const body = (init?: RequestInit) => JSON.parse(String(init?.body))

function requests(routes: Record<string, (init?: RequestInit) => Response>): RequestCheck {
  return (url, init) => {
    const route = Object.keys(routes).find(key => url.includes(key))
    if (!route) throw new Error(`Unexpected request: ${url}`)
    return routes[route](init)
  }
}

const fixtures: Record<
  Platform,
  { fetch: RequestCheck; page?: (args: unknown[]) => unknown; cookies?: Record<string, string> }
> = {
  dayu: {
    fetch: requests({
      '/dashboard/index': () =>
        new Response(
          "var globalConfig = {utoken:'test', wmid: 42, weMediaName:'作者', wmAvator:'//images.test/a'}; var G = {",
        ),
      '/dashboard/save-draft': init => {
        expect(form(init).get('author')).toBe('作者')
        expect(form(init).get('utoken')).toBe('test')
        return json({ data: { _id: '42' } })
      },
    }),
  },
  douyin: {
    cookies: { passport_assist_user: 'logged-in' },
    fetch: requests({}),
    page: ([url, init]) => {
      expect(url).toContain('/web/api/media/aweme/draft?')
      const { draft } = body(init as RequestInit).item.common
      expect(draft).toMatchObject({ long_article: article.markdown, title: article.title, req_type: 0 })
      return { status_code: 0 }
    },
  },
  jianshu: {
    fetch: requests({
      '/settings/basic.json': () => json({ data: { nickname: '作者', preferred_note_type: 'markdown' } }),
      '/author/notebooks': () => json([{ id: 7, name: '默认文集' }]),
      '/author/notes/42': init => {
        expect(init?.method).toBe('PUT')
        expect(body(init).content).toBe(article.markdown)
        return json({ id: 42 })
      },
      '/author/notes': init => {
        expect(body(init).notebook_id).toBe(7)
        return json({ id: 42 })
      },
    }),
  },
  netease: {
    fetch: requests({
      '/wemedia/navinfo.do': () => json({ code: 1, data: { tid: 42, tname: '作者' } }),
      '/api/publishV2.do': init => {
        expect(form(init).get('operation')).toBe('saveDraft')
        expect(form(init).get('ursToken')).toBe('test-token')
        return json({ code: 1, data: 'docId=42' })
      },
    }),
    page: () => 'test-token',
  },
  smzdm: {
    fetch: requests({
      '/tougao/': () =>
        new Response('<a href="/edit/42" class="release-new"><span class="user-name">作者</span></a>'),
      '/api/editor/article/submit': init => {
        expect(form(init).get('submit_type')).toBe('auto_save')
        return json({ error_code: 0 })
      },
    }),
  },
  sohufocus: {
    fetch: requests({
      '/user/status': () => json({ data: { uid: 42, accountName: '作者' } }),
      '/news/info/publishNewsInfo': init => {
        expect(body(init).newsBasic.status).toBe(4)
        return json({ data: { id: 42 } })
      },
    }),
  },
  toutiao: {
    fetch: requests({
      '/mp/agw/media/get_media_info': () => json({ data: { user: { id: 42, screen_name: '作者' } } }),
    }),
    page: ([url, init]) => {
      expect(url).toContain('/mp/agw/article/publish?')
      expect(form(init as RequestInit).get('save')).toBe('0')
      return { err_no: 0, data: { pgc_id: '42' } }
    },
  },
  x: {
    cookies: { auth_token: 'logged-in', ct0: 'csrf', twid: 'u%3D42' },
    fetch: requests({
      '/home': () =>
        new Response(
          '<script>window.__INITIAL_STATE__={"entities":{"users":{"entities":{"42":{"screen_name":"author"}}}}};</script>',
        ),
      '/ArticleEntityDraftCreate': () =>
        json({
          data: { articleentity_create_draft: { article_entity_results: { result: { rest_id: '42' } } } },
        }),
      '/ArticleEntityUpdateTitle': init => {
        expect(body(init).variables.title).toBe(article.title)
        return json({ data: {} })
      },
      '/ArticleEntityUpdateContent': init => {
        expect(body(init).variables.content_state.blocks).toMatchObject([
          { type: 'header-one', text: '测试正文' },
        ])
        return json({ data: {} })
      },
    }),
  },
  xiaohongshu: {
    fetch: requests({
      '/api/galaxy/user/info': () => json({ success: true, data: { userId: '42', userName: '作者' } }),
    }),
    page: ([draft]) => {
      expect(draft).toMatchObject({
        uid: '42',
        content: {
          articleStore: {
            articleTitle: article.title,
            richJson: { type: 'doc', content: [{ type: 'heading', content: [{ text: '测试正文' }] }] },
          },
        },
      })
      return true
    },
  },
  yidian: {
    fetch: requests({
      'mp.yidianzixun.com/model/Article': init => {
        expect(new Headers(init?.headers).get('x-mp-code')).toBe('abc123')
        expect(body(init).status).toBe(0)
        return json({ id: 42 })
      },
      'mp.yidianzixun.com': () =>
        new Response(
          '<script id="__val_">window.mpcode="abc123";window.mpuser={"id":42,"media_name":"作者"};</script>',
        ),
    }),
  },
}

describe('浏览器账号适配器', () => {
  it('将 10 类账号注册到扩展，并提供对应的内容预处理配置', async () => {
    for (const platform of adapters) expect(await getAdapter(platform)).toBeTruthy()
    const ids = getAllPlatformMetas().map(meta => meta.id)
    expect(ids).toEqual(expect.arrayContaining(adapters))
    expect(getPlatformPreprocessConfig('douyin').outputFormat).toBe('markdown')
    expect(getPlatformPreprocessConfig('toutiao').removeLinks).toBe(true)
    expect(getPlatformPreprocessConfig('netease').convertTablesToText).toBe(true)
  })

  it.each(adapters)('%s 检测已登录账号并保存草稿', async platform => {
    const adapter = await getAdapter(platform)
    if (!adapter) throw new Error(`Adapter missing: ${platform}`)
    const fixture = fixtures[platform]
    const fetch = vi.fn(async (url: string, init?: RequestInit) => fixture.fetch(url, init))
    const runtime = {
      type: 'extension',
      fetch,
      cookies: {
        get: async () => Object.entries(fixture.cookies || {}).map(([name, value]) => ({ name, value })),
      },
      tabs: {
        query: async () => [{ id: 1 }],
        create: async () => ({ id: 2 }),
        waitForLoad: async () => {},
        executeScript: async (_id: number, _func: unknown, args: unknown[]) => fixture.page?.(args),
      },
    } as unknown as RuntimeInterface
    await adapter.init(runtime)
    const auth = await adapter.checkAuth()
    expect(auth).toMatchObject({ isAuthenticated: true })
    if (platform === 'x') expect(auth).toMatchObject({ userId: '42', username: 'author' })
    expect(await adapter.publish(article, { draftOnly: false })).toMatchObject({
      platform,
      success: true,
      draftOnly: true,
      postUrl: expect.stringMatching(/^https:\/\//),
    })
  })

  it('一点号将内嵌图片作为文件上传并替换草稿正文中的地址', async () => {
    const adapter = await getAdapter('yidian')
    if (!adapter) throw new Error('Adapter missing: yidian')
    const image = 'data:image/png;base64,AQID'
    const imageUrl = 'https://i1.go2yd.com/image.png'
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === image) {
        expect(init?.credentials).toBe('omit')
        return new Response(new Blob(['image'], { type: 'image/png' }))
      }
      if (url.includes('/upload?action=uploadimage')) {
        expect((init?.body as FormData).get('upfile')).toBeInstanceOf(Blob)
        return json({ status: 'success', url: imageUrl })
      }
      if (url.endsWith('/model/Article')) {
        expect(body(init).content).toContain(`src="${imageUrl}"`)
      }
      return fixtures.yidian.fetch(url, init)
    })
    await adapter.init({ type: 'extension', fetch } as unknown as RuntimeInterface)
    const onImageProgress = vi.fn()
    expect(
      await adapter.publish({ ...article, html: `<img src="${image}">` }, { onImageProgress }),
    ).toMatchObject({
      success: true,
      draftOnly: true,
    })
    expect(onImageProgress).toHaveBeenCalledWith(1, 1)
  })
})
