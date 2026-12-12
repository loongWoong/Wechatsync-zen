/**
 * B站适配器
 */
import { CodeAdapter, type ImageUploadResult } from '../code-adapter'
import { parseHTML } from 'linkedom/worker'
import { convertWebpForUpload } from '../../lib/image-convert'
import type { Article, AuthResult, SyncResult, PlatformMeta } from '../../types'
import type { PublishOptions } from '../types'
import { createLogger } from '../../lib/logger'

const logger = createLogger('Bilibili')

interface BilibiliUserInfo {
  mid: number
  uname: string
  face: string
  isLogin: boolean
}

export class BilibiliAdapter extends CodeAdapter {
  readonly meta: PlatformMeta = {
    id: 'bilibili',
    name: '哔哩哔哩',
    icon: 'https://www.bilibili.com/favicon.ico',
    homepage: 'https://member.bilibili.com/platform/upload/text',
    capabilities: ['article', 'draft', 'image_upload'],
  }

  /** 预处理配置: B站使用 HTML，移除外链 */
  readonly preprocessConfig = {
    outputFormat: 'html' as const,
    removeLinks: true,
  }

  private userInfo: BilibiliUserInfo | null = null
  private csrf: string = ''

  /** B站 API 需要的 Header 规则 */
  private readonly HEADER_RULES = [
    {
      urlFilter: '*://api.bilibili.com/*',
      headers: {
        'Origin': 'https://member.bilibili.com',
        'Referer': 'https://member.bilibili.com/',
      },
      resourceTypes: ['xmlhttprequest'],
    },
  ]

  async checkAuth(): Promise<AuthResult> {
    try {
      const res = await this.get<{
        code: number
        data?: BilibiliUserInfo
      }>('https://api.bilibili.com/x/web-interface/nav?build=0&mobi_app=web')

      logger.debug('checkAuth response:', res)

      if (res.code === 0 && res.data?.isLogin) {
        this.userInfo = res.data
        await this.fetchCsrf()

        return {
          isAuthenticated: true,
          userId: String(res.data.mid),
          username: res.data.uname,
          avatar: res.data.face,
        }
      }

      return { isAuthenticated: false }
    } catch (error) {
      logger.debug('checkAuth: not logged in -', error)
      return { isAuthenticated: false, error: (error as Error).message }
    }
  }

  private async fetchCsrf(): Promise<void> {
    try {
      if (this.runtime.getCookie) {
        const value = await this.runtime.getCookie('.bilibili.com', 'bili_jct')
        this.csrf = value || ''
      }
      logger.debug('CSRF token:', this.csrf ? 'obtained' : 'not found')
    } catch (e) {
      logger.error('Failed to get CSRF:', e)
    }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    return this.withHeaderRules(this.HEADER_RULES, async () => {
      logger.info('Starting publish...')

      if (!this.userInfo) {
        const auth = await this.checkAuth()
        if (!auth.isAuthenticated) {
          throw new Error('请先登录B站')
        }
      }

      // CSRF 只会在 checkAuth 时读取；单独调用（如 CLI 先上传图片）时这里兜底补一次
      if (!this.csrf) {
        await this.fetchCsrf()
      }

      if (!this.csrf) {
        throw new Error('获取 CSRF token 失败，请刷新页面后重试')
      }

      const content = await this.prepareImages(article, options)

      const res = await this.postForm<{
        code: number
        message?: string
        data?: { aid: number }
      }>(
        'https://api.bilibili.com/x/article/creative/draft/addupdate',
        {
          tid: '4',
          title: article.title,
          content: content,
          csrf: this.csrf,
          save: '0',
          pgc_id: '0',
        }
      )

      logger.debug('Draft response:', res)

      if (res.code !== 0 || !res.data?.aid) {
        logger.error('draft save failed', { code: res.code, message: res.message, contentLength: content.length })
        const detail = res.message || JSON.stringify(res).slice(0, 200)
        throw new Error(`保存草稿失败 (code=${res.code}, 内容长度=${content.length}): ${detail}`)
      }

      const draftUrl = `https://member.bilibili.com/platform/upload/text/edit?aid=${res.data.aid}`

      return this.createResult(true, {
        postId: String(res.data.aid),
        postUrl: draftUrl,
        draftOnly: true,
      })
    }).catch((error) => this.createResult(false, {
      error: (error as Error).message,
    }))
  }

  private async prepareImages(article: Article, options?: PublishOptions): Promise<string> {
    const html = article.html || ''
    if (!/<img\b/i.test(html)) return html
    const { document } = parseHTML('')
    const content = document.createElement('div')
    content.innerHTML = html
    const images = Array.from(content.querySelectorAll('img'))
    const uploaded = new Map<string, ImageUploadResult>()

    for (const [index, image] of images.entries()) {
      try {
        const source = image.getAttribute('src') || image.getAttribute('data-src')
        if (!source) throw new Error('缺少图片地址')
        const url = new URL(source.startsWith('//') ? `https:${source}` : source, article.source?.url)
        if (!isBilibiliImage(url)) {
          let result = uploaded.get(url.href)
          if (!result) {
            result = await this.uploadImageByUrl(url.href)
            uploaded.set(url.href, result)
          }
          image.setAttribute('src', result.url)
          if (result.attrs?.size !== undefined) image.setAttribute('size', String(result.attrs.size))
        } else {
          image.setAttribute('src', url.href)
        }
        image.removeAttribute('srcset')
        image.removeAttribute('data-src')
      } catch (error) {
        throw new Error(`B 站正文第 ${index + 1} 张图片处理失败：${(error as Error).message}`)
      }
      options?.onImageProgress?.(index + 1, images.length)
    }
    return content.innerHTML
  }

  override async uploadImage(file: Blob): Promise<string> {
    return this.withHeaderRules(this.HEADER_RULES, async () => {
      await this.fetchCsrf()
      return (await this.uploadBinary(file)).url
    })
  }

  protected async uploadImageByUrl(src: string): Promise<ImageUploadResult> {
    const response = await this.runtime.fetch(src, { credentials: 'omit' })
    if (!response.ok) throw new Error(`图片下载失败 (HTTP ${response.status})`)
    return this.uploadBinary(await response.blob())
  }

  private async uploadBinary(file: Blob): Promise<ImageUploadResult> {
    if (!this.csrf) throw new Error('CSRF token 未获取，请先在浏览器登录 B 站并刷新创作中心')
    const { blob, ext } = await convertWebpForUpload(file)
    if (!blob.size || !ext) throw new Error(`B 站图片格式不支持（${blob.type || '未知格式'}）`)

    const form = new FormData()
    form.append('binary', blob, `image.${ext}`)
    form.append('csrf', this.csrf)
    const response = await this.runtime.fetch('https://api.bilibili.com/x/article/creative/article/upcover', {
      method: 'POST',
      credentials: 'include',
      body: form,
    })

    let result: { code?: number; message?: string; data?: { url?: string; size?: number } }
    try {
      result = await response.json()
    } catch {
      const type = response.headers.get('content-type') || '未知响应类型'
      throw new Error(`B 站图片接口返回非 JSON 响应 (HTTP ${response.status}, ${type})，请确认创作中心登录状态`)
    }
    if (!response.ok || result?.code !== 0 || !result.data?.url) {
      throw new Error(`B 站图片上传失败 (HTTP ${response.status}, code=${result?.code ?? '未知'})：${result?.message || '接口没有返回图片地址'}`)
    }

    const url = new URL(result.data.url.startsWith('//') ? `https:${result.data.url}` : result.data.url)
    if (!isBilibiliImage(url)) throw new Error('B 站图片接口未返回可用于草稿的 CDN 地址')
    url.protocol = 'https:'
    return {
      url: url.href,
      attrs: result.data.size === undefined ? undefined : { size: result.data.size },
    }
  }
}

function isBilibiliImage(url: URL): boolean {
  return /^https?:$/.test(url.protocol) && /(?:^|\.)(?:hdslb\.com|bilibili\.com|biliimg\.com)$/i.test(url.hostname)
}
