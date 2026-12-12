import type {
  Article,
  AuthResult,
  Category,
  PlatformMeta,
  PreprocessConfig,
  PublishOptions,
  SyncResult,
} from '@wechatsync/core'
import { BrowserAdapter, errorMessage, sameSiteHeaders } from './browser-adapter'

const BASE = 'https://www.jianshu.com'
const WRITER = `${BASE}/writer`
const ACCEPT = { Accept: 'application/json' }

export class JianshuAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'jianshu',
    name: '简书',
    icon: `${BASE}/favicon.ico`,
    homepage: BASE,
    capabilities: ['article', 'draft', 'image_upload', 'categories'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = { outputFormat: 'html' }

  private async getProfile() {
    const { data } = await this.get<{
      data?: { nickname?: string; avatar?: string; preferred_note_type?: string }
    }>(`${BASE}/settings/basic.json`, ACCEPT)
    return data
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      const profile = await this.getProfile()
      if (!profile?.nickname) return { isAuthenticated: false }
      return { isAuthenticated: true, username: profile.nickname, avatar: profile.avatar }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  async getCategories(): Promise<Category[]> {
    const notebooks = await this.get<Array<{ id: number; name: string }>>(`${BASE}/author/notebooks`, ACCEPT)
    if (!Array.isArray(notebooks)) throw new Error('读取简书文集失败')
    return notebooks.map(({ id, name }) => ({ id: String(id), name }))
  }

  protected async uploadImageByUrl(src: string) {
    const blob = await this.downloadImage(src)
    const extension = blob.type.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg'
    const filename = `image_${Date.now()}.${extension}`
    const { token, key } = await this.get<{ token?: string; key?: string }>(
      `${BASE}/upload_images/token.json?filename=${encodeURIComponent(filename)}`,
      ACCEPT,
    )
    if (!token || !key) throw new Error('图片上传凭证无效')
    const form = new FormData()
    form.append('token', token)
    form.append('key', key)
    form.append('file', blob, filename)
    form.append('x:protocol', 'https')
    const response = await this.runtime.fetch('https://upload.qiniup.com/', {
      method: 'POST',
      body: form,
      credentials: 'omit',
    })
    if (!response.ok) throw new Error(`图片上传失败 (HTTP ${response.status})`)
    const { url } = (await response.json()) as { url?: string }
    if (!url) throw new Error('图片上传失败')
    return { url }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      return await this.withHeaderRules([sameSiteHeaders(WRITER)], async () => {
        const profile = await this.getProfile()
        if (!profile?.nickname) throw new Error('请先登录简书')
        const notebooks = await this.getCategories()
        const notebook =
          notebooks.find(({ id, name }) => article.category === id || article.category === name) ??
          notebooks[0]
        if (!notebook) throw new Error('没有可用的文集')

        const { id } = await this.postJson<{ id?: number }>(
          `${BASE}/author/notes`,
          {
            at_bottom: false,
            notebook_id: Number(notebook.id),
            title: article.title,
          },
          ACCEPT,
        )
        if (!id) throw new Error('创建草稿失败')
        const source = profile.preferred_note_type === 'markdown' ? article.markdown : article.html || ''
        const content = await this.processImages(source, src => this.uploadImageByUrl(src), {
          skipPatterns: ['jianshu.com', 'jianshuapi.com', 'upload-images.jianshu.io'],
          onProgress: options?.onImageProgress,
        })
        const edit = await this.runtime.fetch(`${BASE}/author/notes/${id}`, {
          method: 'PUT',
          credentials: 'include',
          headers: { ...ACCEPT, 'Content-Type': 'application/json; charset=UTF-8' },
          body: JSON.stringify({ id: String(id), autosave_control: 1, title: article.title, content }),
        })
        if (!edit.ok || !(await edit.json()).id) throw new Error('更新草稿失败')
        return this.createResult(true, {
          postId: String(id),
          postUrl: `${WRITER}#/notebooks/${notebook.id}/notes/${id}`,
          draftOnly: true,
        })
      })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
