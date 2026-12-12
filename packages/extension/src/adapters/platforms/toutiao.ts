import type {
  Article,
  AuthResult,
  PlatformMeta,
  PreprocessConfig,
  PublishOptions,
  SyncResult,
} from '@wechatsync/core'
import { convertWebpForUpload } from '@wechatsync/core'
import { parseHTML } from 'linkedom/worker'
import { BrowserAdapter, errorMessage, sameSiteHeaders } from './browser-adapter'

const BASE = 'https://mp.toutiao.com'
const EDITOR = `${BASE}/profile_v4/graphic/publish`

const HEADER_RULES = [sameSiteHeaders(EDITOR)]

function imageUrls(image: Element, page?: string): string[] {
  const urls = new Set<string>()
  for (const name of ['src', 'data-src', 'data-original', 'data-actualsrc', '_src']) {
    const src = image.getAttribute(name)?.trim()
    if (!src) continue
    try {
      const url = new URL(src.startsWith('//') ? `https:${src}` : src, page || undefined)
      if (['http:', 'https:', 'data:'].includes(url.protocol)) urls.add(url.href)
    } catch {
      // 图片可能还有其他来源属性。
    }
  }

  for (const src of [...urls]) {
    const url = new URL(src)
    // 知乎的对象键可能没有文件扩展名，尝试同一图片的标准 CDN 地址。
    if (!/^pic\d+\.zhimg\.com$/i.test(url.hostname) || !/^\/v2-[a-f0-9]{32}$/i.test(url.pathname)) continue
    for (const extension of ['.jpg', '.png', '.webp']) {
      const variant = new URL(url)
      variant.pathname += extension
      urls.add(variant.href)
    }
  }
  return [...urls]
}

async function normalizeImage(blob: Blob): Promise<Blob> {
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer())
  const signature = String.fromCharCode(...bytes)
  let mime: string
  if (signature.startsWith('\x89PNG\r\n\x1a\n')) mime = 'image/png'
  else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) mime = 'image/jpeg'
  else if (signature.startsWith('GIF87a') || signature.startsWith('GIF89a')) mime = 'image/gif'
  else if (signature.startsWith('RIFF') && signature.slice(8) === 'WEBP') mime = 'image/webp'
  else throw new Error(`源文件不是头条可上传的图片（${blob.type || '未知格式'}）`)
  const result = await convertWebpForUpload(blob.type === mime ? blob : new Blob([blob], { type: mime }))
  return result.blob
}

export class ToutiaoAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'toutiao',
    name: '头条',
    icon: 'https://sf1-ttcdn-tos.pstatp.com/obj/ttfe/pgcfe/sz/mp_logo.png',
    homepage: EDITOR,
    capabilities: ['article', 'draft', 'image_upload', 'cover'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = {
    outputFormat: 'html',
    removeLinks: true,
    removeEmptyImages: true,
    removeDataAttributes: true,
    flattenNestedBold: true,
    unwrapSingleChildSpans: true,
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      const { data } = await this.get<{
        data?: { user?: { id?: number | string; screen_name?: string; https_avatar_url?: string } }
      }>(`${BASE}/mp/agw/media/get_media_info`)
      const user = data?.user
      if (!user?.id) return { isAuthenticated: false }
      return {
        isAuthenticated: true,
        userId: String(user.id),
        username: user.screen_name,
        avatar: user.https_avatar_url,
      }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  private async getCsrfToken(): Promise<string> {
    const response = await this.runtime.fetch(`${BASE}/ttwid/check/`, {
      method: 'HEAD',
      credentials: 'include',
      headers: { 'x-secsdk-csrf-request': '1', 'x-secsdk-csrf-version': '1.2.22' },
    })
    const token = response.headers.get('x-ware-csrf-token')
    if (!token) throw new Error(`获取头条 CSRF token 失败 (HTTP ${response.status})，请重新登录头条`)
    return token
  }

  private async uploadDraftImage(blob: Blob, csrfToken: string) {
    const filename = `image.${blob.type === 'image/jpeg' ? 'jpg' : blob.type.split('/')[1]}`
    const form = new FormData()
    form.append('image', blob, filename)
    const { code, data, message } = await this.postMultipart<{
      code: number
      message?: string
      data?: { image_url?: string; image_uri?: string; image_width?: number; image_height?: number }
    }>(`${BASE}/spice/image?upload_source=20020002&aid=1231&device_platform=web`, form, {
      'x-secsdk-csrf-token': csrfToken,
    })
    const uri = data?.image_uri?.trim()
    const rawUrl = data?.image_url?.trim()
    const url = rawUrl?.startsWith('//') ? `https:${rawUrl}` : rawUrl
    if (code !== 0 || !url || !/^https?:\/\//i.test(url) || !uri) {
      throw new Error(message || '上传接口没有返回有效的图片地址和 URI')
    }
    return { url, uri, mime: blob.type, width: data?.image_width || 0, height: data?.image_height || 0 }
  }

  override async uploadImage(file: Blob): Promise<string> {
    return this.withHeaderRules(HEADER_RULES, async () => {
      const image = await normalizeImage(file)
      return (await this.uploadDraftImage(image, await this.getCsrfToken())).url
    })
  }

  private async readArticleImage(urls: string[]): Promise<Blob> {
    let failure: unknown = new Error('缺少可下载的图片地址')
    for (const url of urls) {
      try {
        return await normalizeImage(await this.downloadImage(url))
      } catch (error) {
        failure = error
      }
    }
    throw failure
  }

  private async prepareContent(article: Article, options?: PublishOptions): Promise<string> {
    const html = (article.html || '').replace(/<figure[^>]*>\s*<\/figure>/gi, '').replace(/\n{3,}/g, '\n\n')
    const { document } = parseHTML('')
    const content = document.createElement('div')
    content.innerHTML = html
    const images = Array.from(content.querySelectorAll('img'))
    if (!images.length) return html

    let csrfToken: string | undefined
    const uploaded = new Map<string, Awaited<ReturnType<ToutiaoAdapter['uploadDraftImage']>>>()
    for (const [index, image] of images.entries()) {
      const urls = imageUrls(image, article.source?.url)
      const key = JSON.stringify(urls)
      try {
        let result = uploaded.get(key)
        if (!result) {
          const blob = await this.readArticleImage(urls)
          csrfToken ??= await this.getCsrfToken()
          result = await this.uploadDraftImage(blob, csrfToken)
          uploaded.set(key, result)
        }

        const newImage = document.createElement('img')
        newImage.setAttribute('src', result.url)
        const alt = image.getAttribute('alt')
        if (alt) newImage.setAttribute('alt', alt)
        newImage.setAttribute('class', '')
        newImage.setAttribute('ic-uri', '')
        newImage.setAttribute('image_type', result.mime)
        newImage.setAttribute('mime_type', '')
        newImage.setAttribute('web_uri', result.uri)
        newImage.setAttribute('img_width', String(result.width))
        newImage.setAttribute('img_height', String(result.height))
        if (image.closest('.pgc-img')) {
          image.replaceWith(newImage)
        } else {
          const wrapper = document.createElement('div')
          wrapper.className = 'pgc-img'
          const caption = document.createElement('p')
          caption.className = 'pgc-img-caption'
          wrapper.append(newImage, caption)
          image.replaceWith(wrapper)
        }
      } catch (error) {
        throw new Error(`头条正文第 ${index + 1} 张图片处理失败：${errorMessage(error)}`)
      }
      options?.onImageProgress?.(index + 1, images.length)
    }
    return content.innerHTML
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      return await this.withHeaderRules(HEADER_RULES, async () => {
        const content = await this.prepareContent(article, options)
        const wordCount = content.replace(/<[^>]+>|&[a-z]+;|\s+/gi, '').length
        const fields = new URLSearchParams({
          pgc_id: '0',
          source: '29',
          content,
          title: article.title,
          extra: JSON.stringify({
            content_source: 100000000402,
            content_word_cnt: wordCount,
            is_multi_title: 0,
            sub_titles: [],
            gd_ext: {
              entrance: '',
              from_page: 'publisher_mp',
              enter_from: 'PC',
              device_platform: 'mp',
              is_message: 0,
            },
          }),
          search_creation_info: JSON.stringify({ searchTopOne: 0, abstract: '', clue_id: '' }),
          title_id: `${Date.now()}_${Math.random().toString().slice(2, 18)}`,
          mp_editor_stat: '{}',
          is_refute_rumor: '0',
          save: '0',
          timer_status: '0',
          timer_time: '',
          educluecard: '',
          draft_form_data: JSON.stringify({ coverType: 3 }),
          pgc_feed_covers: '[]',
          article_ad_type: '0',
          is_fans_article: '0',
          govern_forward: '0',
          praise: '0',
          disable_praise: '0',
          tree_plan_article: '0',
          activity_tag: '0',
          trends_writing_tag: '0',
          claim_exclusive: '0',
        })
        const response = await this.fetchInTab<{
          err_no: number
          message?: string
          data?: { pgc_id?: string }
        }>(`${BASE}/mp/agw/article/publish?source=mp&type=article&aid=1231`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: fields.toString(),
        })
        const postId = response.data?.pgc_id
        if (response.err_no !== 0 || !postId)
          throw new Error(response.message || `保存草稿失败 (${response.err_no})`)
        return this.createResult(true, {
          postId: String(postId),
          postUrl: `${EDITOR}?pgc_id=${postId}`,
          draftOnly: true,
        })
      })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
