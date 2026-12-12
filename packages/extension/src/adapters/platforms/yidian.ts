import type {
  Article,
  AuthResult,
  PlatformMeta,
  PreprocessConfig,
  PublishOptions,
  SyncResult,
} from '@wechatsync/core'
import { BrowserAdapter, errorMessage } from './browser-adapter'

const BASE = 'https://mp.yidianzixun.com'

export class YidianAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'yidian',
    name: '一点号',
    icon: 'https://www.yidianzixun.com/favicon.ico',
    homepage: BASE,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = { outputFormat: 'html', removeLinks: true }

  private async getAccount() {
    const page = await this.get<string>(BASE)
    const script = page.match(/<script id="__val_"[^>]*>([\s\S]*?)<\/script>/)?.[1]
    const user = script?.match(/window\.mpuser\s*=\s*(\{[\s\S]*?\});/)?.[1]
    if (!user) return null
    const info = JSON.parse(user) as { id?: string | number; media_name?: string; media_pic?: string }
    const mpCode = script?.match(/window\.mpcode\s*=\s*['"]([a-f0-9]+)['"]/i)?.[1]
    return info.id ? { ...info, id: String(info.id), mpCode } : null
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      const account = await this.getAccount()
      if (!account) return { isAuthenticated: false, error: '未登录' }
      return {
        isAuthenticated: true,
        userId: account.id,
        username: account.media_name,
        avatar: account.media_pic,
      }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  private requestHeaders(mpCode?: string): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json, text/plain, */*' }
    if (mpCode) headers['x-mp-code'] = mpCode
    return headers
  }

  protected async uploadImageByUrl(src: string, headers?: Record<string, string>) {
    headers ??= this.requestHeaders((await this.getAccount())?.mpCode)
    if (/^https?:\/\//i.test(src)) {
      try {
        const image = await this.get<{ status: string; inner_addr?: string }>(
          `${BASE}/api/getImageFromUrl?src=${encodeURIComponent(src)}`,
          headers,
        )
        if (image.status === 'success' && image.inner_addr) return { url: image.inner_addr }
      } catch {
        // URL 导入失败时改传图片文件。
      }
    }
    const blob = await this.downloadImage(src)
    const extension = blob.type.split('/')[1] || 'png'
    const form = new FormData()
    form.append('upfile', blob, `image_${Date.now()}.${extension}`)
    const response = await this.postMultipart<{ status: string; url?: string }>(
      `${BASE}/upload?action=uploadimage&picType=wemedia_cnt`,
      form,
      headers,
    )
    if (response.status !== 'success' || !response.url) throw new Error('图片上传失败')
    return { url: response.url }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      const account = await this.getAccount()
      if (!account) throw new Error('请先登录一点号')
      const headers = this.requestHeaders(account.mpCode)
      const content = await this.processImages(
        article.html || '',
        src => this.uploadImageByUrl(src, headers),
        {
          onProgress: options?.onImageProgress,
        },
      )
      const { id } = await this.postJson<{ id?: string | number }>(
        `${BASE}/model/Article`,
        {
          title: article.title,
          cate: '',
          cateB: '',
          coverType: 'default',
          covers: [],
          content,
          hasSubTitle: 0,
          subTitle: '',
          original: 0,
          reward: 0,
          videos: [],
          audios: [],
          votes: {
            vote_id: '',
            vote_options: [],
            vote_end_time: '',
            vote_title: '',
            vote_type: 1,
            isAdded: false,
          },
          images: [],
          goods: [],
          is_mobile: 0,
          status: 0,
          import_url: '',
          import_hash: '',
          image_urls: {},
          minTimingHour: 3,
          maxTimingDay: 7,
          tags: [],
          isPubed: false,
          lastSaveTime: '',
          dirty: false,
          editorType: 'articleEditor',
          activity_id: 0,
          join_activity: 0,
          wm_globallink: '',
          wm_globaltime: '',
          outsideImages: [],
          wm_content_source: { type: 1 },
          notSaveToStore: true,
        },
        { ...headers, 'Content-Type': 'application/json;charset=UTF-8' },
      )
      if (!id) throw new Error('保存草稿失败')
      return this.createResult(true, {
        postId: String(id),
        postUrl: `${BASE}/#/Writing/${id}`,
        draftOnly: true,
      })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
