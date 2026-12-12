import type {
  Article,
  AuthResult,
  PlatformMeta,
  PreprocessConfig,
  PublishOptions,
  SyncResult,
} from '@wechatsync/core'
import { BrowserAdapter, errorMessage, sameSiteHeaders } from './browser-adapter'

const BASE = 'https://post.smzdm.com'
const CONTRIBUTIONS = `${BASE}/tougao/`

export class SmzdmAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'smzdm',
    name: '什么值得买',
    icon: 'https://www.smzdm.com/favicon.ico',
    homepage: CONTRIBUTIONS,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = { outputFormat: 'html', removeLinks: true }

  private async getContributionsPage() {
    const html = await this.get<string>(CONTRIBUTIONS)
    if (html.includes('probe.js') || html.includes('var buid')) {
      throw new Error('请在浏览器中打开什么值得买投稿页并完成验证，再重新同步')
    }
    return html
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      const html = await this.getContributionsPage()
      if (!html.includes('release-new')) return { isAuthenticated: false, error: '未登录' }
      const name =
        html.match(/class="user-name[^"]*"[^>]*>([^<]+)</) ?? html.match(/nickname['"]\s*:\s*['"]([^'"]+)/)
      const avatar =
        html.match(/class="user-avatar[^"]*"[^>]*src="([^"]+)"/) ??
        html.match(/avatar['"]\s*:\s*['"]([^'"]+)/)
      return { isAuthenticated: true, username: name?.[1].trim(), avatar: avatar?.[1] }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  protected async uploadImageByUrl(src: string, articleId?: string) {
    if (!articleId) throw new Error('上传图片需要先创建文章')
    const blob = await this.downloadImage(src)
    const form = new FormData()
    form.append('imgFile', blob, 'WU_FILE_0')
    form.append('type', blob.type || 'image/png')
    form.append('article_id', articleId)
    form.append('insert', '1')
    form.append('storage', '1')
    form.append('size', String(blob.size))
    const result = await this.postMultipart<{
      error_code: number
      error_msg?: string
      data?: { url?: string }
    }>(`${BASE}/api/images/upload/local`, form)
    if (result.error_code !== 0 || !result.data?.url) throw new Error(result.error_msg || '图片上传失败')
    return { url: result.data.url }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      return await this.withHeaderRules([sameSiteHeaders(`${BASE}/`)], async () => {
        const html = await this.getContributionsPage()
        const editLink =
          html.match(/href="\/edit\/([^"]+)"\s+class="release-new"/) ??
          html.match(/class="release-new"[^>]*href="\/edit\/([^"]+)"/)
        const postId = editLink?.[1]
        if (!postId) throw new Error('无法创建新文章，请确认已登录什么值得买')
        const content = await this.processImages(
          article.html || '',
          src => this.uploadImageByUrl(src, postId),
          {
            skipPatterns: ['zdmimg.com', 'smzdm.com'],
            onProgress: options?.onImageProgress,
          },
        )
        const result = await this.postForm<{ error_code: number; error_msg?: string }>(
          `${BASE}/api/editor/article/submit`,
          {
            article_id: postId,
            submit_type: 'auto_save',
            title: article.title,
            editorValue: content,
            series_title: '',
            focus_image: '',
            series_order_id: '0',
            series_id: '0',
            anonymous: '0',
            first_publish: '0',
            remark: '',
            create_state_type: '3',
            ai_state_type: '3',
            square_pic_url: '',
            cover_image_rectangle: '',
            custom_topics: '',
            group_id: '',
          },
          { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        )
        if (result.error_code !== 0) throw new Error(result.error_msg || '保存草稿失败')
        return this.createResult(true, { postId, postUrl: `${BASE}/edit/${postId}`, draftOnly: true })
      })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
