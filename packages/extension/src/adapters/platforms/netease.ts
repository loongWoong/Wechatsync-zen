import type {
  Article,
  AuthResult,
  PlatformMeta,
  PreprocessConfig,
  PublishOptions,
  SyncResult,
} from '@wechatsync/core'
import { BrowserAdapter, errorMessage, sameSiteHeaders } from './browser-adapter'

const BASE = 'https://mp.163.com'
const EDITOR = `${BASE}/subscribe_v4/index.html`

interface NeteaseAccount {
  tid: string | number
  realUserId?: string | number
  tname?: string
  icon?: string
}

export class NeteaseAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'netease',
    name: '网易号',
    icon: 'https://static.ws.126.net/163/f2e/news/yxybd_pc/resource/static/share-icon.png',
    homepage: `${BASE}/#/article-publish`,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = { outputFormat: 'html', convertTablesToText: true }

  private async getAccount(): Promise<NeteaseAccount | undefined> {
    const { code, data } = await this.get<{ code: number; data?: NeteaseAccount }>(
      `${BASE}/wemedia/navinfo.do?_=${Date.now()}`,
    )
    if (code === 1 && data?.tid) return data
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      const account = await this.getAccount()
      if (!account) return { isAuthenticated: false }
      return {
        isAuthenticated: true,
        userId: String(account.tid),
        username: account.tname,
        avatar: account.icon,
      }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  protected async uploadImageByUrl(src: string, account?: NeteaseAccount) {
    account ??= await this.getAccount()
    if (!account) throw new Error('请先登录网易号')
    const form = new FormData()
    form.append('file', await this.downloadImage(src), 'image.jpg')
    const response = await this.postMultipart<{
      code: number
      msg?: string
      data?: { url?: string; picUrl?: string }
    }>(`${BASE}/wemedia/article/api/uploadCoverImage.do?wemediaId=${account.tid}`, form)
    const url = response.data?.url || response.data?.picUrl
    if (response.code !== 1 || !url) throw new Error(response.msg || '图片上传失败')
    return { url }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      return await this.withHeaderRules([sameSiteHeaders(EDITOR)], async () => {
        const account = await this.getAccount()
        if (!account) throw new Error('请先登录网易号')
        const { tabs, id } = await this.platformTab(`${EDITOR}#/article-publish`)
        const ursToken = await tabs.executeScript(id, async () => {
          const api = (window as Window & { neg?: { getToken(): Promise<{ code: number; token?: string }> } })
            .neg
          const result = await api?.getToken()
          return result?.code === 200 ? result.token || '' : ''
        }, [])
        const wemediaId = String(account.tid)
        const params = new URLSearchParams({
          _: String(Date.now()),
          wemediaId,
          realUserId: String(account.realUserId ?? ''),
        })
        const content = await this.processImages(
          article.html || '',
          src => this.uploadImageByUrl(src, account),
          {
            skipPatterns: ['126.net', '163.com', 'netease.com'],
            onProgress: options?.onImageProgress,
          },
        )
        const { code, msg, data } = await this.postForm<{ code: number; msg?: string; data?: string }>(
          `${BASE}/wemedia/article/status/api/publishV2.do?${params}`,
          {
            wemediaId,
            articleId: '-1',
            title: article.title,
            content,
            cover: 'threeImg',
            operation: 'saveDraft',
            scheduled: '0',
            ursToken,
            onlineState: '1',
            picUrl: '',
            original: '0',
            subjectId: '',
          },
          {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
          },
        )
        if (code !== 1) throw new Error(msg || '保存草稿失败')
        const postId = data ? new URLSearchParams(data).get('docId') || data : undefined
        const postUrl = postId ? `${EDITOR}#/article-publish/${postId}?option=editDraft` : this.meta.homepage
        return this.createResult(true, { postId, postUrl, draftOnly: true })
      })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
