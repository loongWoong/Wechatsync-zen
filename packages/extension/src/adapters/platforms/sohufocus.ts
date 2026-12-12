import type {
  Article,
  AuthResult,
  PlatformMeta,
  PreprocessConfig,
  PublishOptions,
  SyncResult,
} from '@wechatsync/core'
import { BrowserAdapter, errorMessage } from './browser-adapter'

const API = 'https://mp-fe-pc.focus.cn'
const EDITOR = 'https://mp.focus.cn/fe/index.html#/info'

export class SohuFocusAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'sohufocus',
    name: '搜狐焦点',
    icon: 'https://mp.focus.cn/favicon.ico',
    homepage: `${EDITOR}/draft`,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = { outputFormat: 'html' }

  async checkAuth(): Promise<AuthResult> {
    try {
      const { data } = await this.get<{ data?: { uid?: number | string; accountName?: string } }>(
        `${API}/user/status`,
      )
      if (!data?.uid) return { isAuthenticated: false, error: '未登录' }
      return { isAuthenticated: true, userId: String(data.uid), username: data.accountName }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  protected async uploadImageByUrl(src: string) {
    const form = new FormData()
    form.append('image', await this.downloadImage(src), `${Date.now()}.jpg`)
    const response = await this.postMultipart<{ code: number; data?: string }>(
      `${API}/common/image/upload?type=2`,
      form,
    )
    if (response.code !== 200 || !response.data) throw new Error('图片上传失败')
    return { url: `https://t-img.51f.com/sh740wsh${response.data}` }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      const content = await this.processImages(
        article.html || article.markdown,
        src => this.uploadImageByUrl(src),
        {
          onProgress: options?.onImageProgress,
        },
      )
      const response = await this.postJson<{ data?: { id?: string | number } }>(
        `${API}/news/info/publishNewsInfo`,
        {
          projectIds: [],
          newsBasic: {
            id: '',
            cityId: 0,
            title: article.title,
            category: 1,
            headImg: '',
            newsAbstract: '',
            isGuide: 0,
            status: 4,
          },
          newsContent: { content: content.replace(/>\s+</g, '><') },
          videoIds: [],
        },
      )
      if (!response.data?.id) throw new Error('保存草稿失败')
      const postId = String(response.data.id)
      return this.createResult(true, { postId, postUrl: `${EDITOR}/subinfo/${postId}`, draftOnly: true })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
