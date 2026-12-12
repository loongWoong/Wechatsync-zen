import type {
  Article,
  AuthResult,
  PlatformMeta,
  PreprocessConfig,
  PublishOptions,
  SyncResult,
} from '@wechatsync/core'
import { BrowserAdapter, errorMessage, sameSiteHeaders } from './browser-adapter'

const DASHBOARD = 'https://mp.dayu.com/dashboard'
const HEADER_RULES = [
  sameSiteHeaders('https://mp.dayu.com/'),
  sameSiteHeaders('https://mp.dayu.com/', 'ns.dayu.com'),
]

interface DayuAccount {
  token: string
  uploadSign: string
  id: string
  name: string
  avatar: string
}

export class DayuAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'dayu',
    name: '大鱼号',
    icon: 'https://image.uc.cn/s/uae/g/1v/images/index/favicon.ico',
    homepage: `${DASHBOARD}/account/profile`,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = { outputFormat: 'html' }

  private async getAccount(): Promise<DayuAccount | null> {
    const html = await this.get<string>(`${DASHBOARD}/index`)
    const config = html.match(/\bvar globalConfig\s*=\s*([\s\S]*?)(?:\bvar G\s*=|<\/script>)/)?.[1]
    if (!config) return null
    const read = (key: string) =>
      config
        .match(new RegExp(`(?:^|[,{]\\s*)["']?${key}["']?\\s*:\\s*(?:"([^"]*)"|'([^']*)'|(\\d+))`))
        ?.slice(1)
        .find(value => value !== undefined) ?? ''
    const token = read('utoken')
    if (!token) return null
    return {
      token,
      uploadSign: read('nsImageUploadSign'),
      id: read('wmid'),
      name: read('weMediaName'),
      avatar: read('wmAvator').replace(/^\/\//, 'https://'),
    }
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      const account = await this.getAccount()
      if (!account) return { isAuthenticated: false }
      return { isAuthenticated: true, userId: account.id, username: account.name, avatar: account.avatar }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  protected async uploadImageByUrl(src: string, account?: DayuAccount) {
    account ??= (await this.getAccount()) ?? undefined
    if (!account?.uploadSign) throw new Error('请先登录大鱼号')
    const blob = await this.downloadImage(src)
    const name = `${Date.now()}.jpg`
    const form = new FormData()
    form.append('upfile', blob, name)
    form.append('type', blob.type || 'image/jpeg')
    form.append('id', 'WU_FILE_1')
    form.append('fileid', `uploadm-${Math.floor(Math.random() * 1e6)}`)
    form.append('name', name)
    form.append('lastModifiedDate', new Date().toString())
    form.append('size', String(blob.size))
    const params = new URLSearchParams({
      appid: 'website',
      fromMaterial: '0',
      wmid: account.id,
      wmname: account.name,
      sign: account.uploadSign,
    })
    const { data } = await this.postMultipart<{ data?: { imgInfo?: { url?: string } } }>(
      `https://ns.dayu.com/article/imageUpload?${params}`,
      form,
    )
    if (!data?.imgInfo?.url) throw new Error('图片上传失败')
    return { url: data.imgInfo.url }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      return await this.withHeaderRules(HEADER_RULES, async () => {
        const account = await this.getAccount()
        if (!account) throw new Error('请先登录大鱼号')
        let cover = ''
        const content = await this.processImages(
          article.html || '',
          async src => {
            const image = await this.uploadImageByUrl(src, account)
            cover ||= image.url
            return image
          },
          { skipPatterns: ['dayu.com', 'uc.cn'], onProgress: options?.onImageProgress },
        )
        const response = await this.postForm<{ error?: string; data?: { _id?: string } }>(
          `${DASHBOARD}/save-draft`,
          {
            title: article.title,
            content,
            author: account.name,
            coverImg: cover,
            article_type: '1',
            utoken: account.token,
            cover_from: 'auto',
          },
          { utoken: account.token },
        )
        const postId = response.data?._id
        if (!postId) throw new Error(response.error || '保存草稿失败')
        return this.createResult(true, {
          postId,
          postUrl: `${DASHBOARD}/article/write?draft_id=${postId}`,
          draftOnly: true,
        })
      })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
