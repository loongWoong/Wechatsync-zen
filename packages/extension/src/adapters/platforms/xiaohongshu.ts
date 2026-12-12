import type {
  Article,
  AuthResult,
  PlatformMeta,
  PreprocessConfig,
  PublishOptions,
  RuntimeInterface,
  SyncResult,
} from '@wechatsync/core'
import { convertWebpForUpload } from '@wechatsync/core'
import { BrowserAdapter, errorMessage, sameSiteHeaders } from './browser-adapter'
import { parseNote, type NoteImage } from './xiaohongshu-content'
import { createNoteDraft } from './xiaohongshu-draft'

const BASE = 'https://creator.xiaohongshu.com'
const EDITOR = `${BASE}/publish/publish?from=menu&target=article`
const MAX_LENGTH = 10000

type CreatorTab = { tabs: NonNullable<RuntimeInterface['tabs']>; id: number }
type User = { userId: string | number; userName?: string; userAvatar?: string }

export class XiaohongshuAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'xiaohongshu',
    name: '小红书',
    icon: 'https://www.xiaohongshu.com/favicon.ico',
    homepage: EDITOR,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = { outputFormat: 'markdown' }

  private async getUser(): Promise<User | undefined> {
    try {
      const response = await this.withHeaderRules([sameSiteHeaders(EDITOR)], () =>
        this.get<{ success: boolean; data?: User }>(`${BASE}/api/galaxy/user/info`, {
          Accept: 'application/json, text/plain, */*',
        }),
      )
      if (response.success && response.data?.userId) return response.data
    } catch (error) {
      // 区分「登录态/网络问题」与后续的图片上传失败，避免统一显示 Failed to fetch
      throw new Error(`获取小红书用户信息失败：${errorMessage(error)}`)
    }
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      const user = await this.getUser()
      if (!user) return { isAuthenticated: false, error: '未登录小红书创作者平台' }
      return {
        isAuthenticated: true,
        userId: String(user.userId),
        username: user.userName,
        avatar: user.userAvatar,
      }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  private async getDraftUser(tab: CreatorTab): Promise<User | undefined> {
    try {
      return await this.getUser()
    } catch (error) {
      const response = await tab.tabs
        .executeScript(
          tab.id,
          async () => {
            if (location.origin !== 'https://creator.xiaohongshu.com') return undefined
            const result = await fetch('/api/galaxy/user/info', { credentials: 'include' })
            if (!result.ok) return undefined
            return result.json() as Promise<{ success?: boolean; data?: User }>
          },
          [],
        )
        .catch(() => undefined)
      if (response?.success && response.data?.userId) return response.data
      throw error
    }
  }

  override async uploadImage(file: Blob): Promise<string> {
    return (await this.uploadNoteBlob(file, await this.platformTab(EDITOR, true))).url
  }

  private async uploadNoteImage(src: string, tab: CreatorTab): Promise<NoteImage> {
    let blob: Blob
    try {
      blob = await this.downloadImage(src)
    } catch (error) {
      throw new Error(`下载图片失败：${errorMessage(error)}`)
    }
    return this.uploadNoteBlob(blob, tab)
  }

  private async uploadNoteBlob(file: Blob, { tabs, id }: CreatorTab): Promise<NoteImage> {
    const { blob, mime, ext } = await convertWebpForUpload(file)
    if (!blob.size || !ext) throw new Error(`小红书图片格式不支持（${mime || '未知格式'}）`)
    let width = 0
    let height = 0
    try {
      const image = await createImageBitmap(blob)
      width = image.width
      height = image.height
      image.close()
    } catch {
      // 无法解析尺寸时由编辑器按默认尺寸显示。
    }

    const result = await tabs.executeScript(id, async () => {
      try {
        if (location.origin !== 'https://creator.xiaohongshu.com') throw new Error('请先登录小红书创作者平台')
        const endpoint =
          '/api/media/v1/upload/creator/permit?biz_name=spectrum&scene=image&file_count=1&version=1&source=web'
        const creator = window as Window & { _webmsxyw?: (url: string) => Record<string, string> | undefined }
        const headers = new Headers({ Accept: 'application/json, text/plain, */*' })
        const signature = creator._webmsxyw?.(endpoint)
        for (const name of ['X-s', 'X-t', 'X-s-common']) {
          if (signature?.[name]) headers.set(name, signature[name])
        }
        const response = await fetch(endpoint, { credentials: 'include', headers })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = (await response.json()) as {
          success?: boolean
          msg?: string
          data?: { uploadTempPermits?: Array<{ uploadAddr: string; token: string; fileIds?: string[] }> }
        }
        if (!data.success || !Array.isArray(data.data?.uploadTempPermits)) {
          throw new Error(data.msg || '创作者平台没有返回上传凭证')
        }
        const permits = data.data.uploadTempPermits.filter(
          permit =>
            /^ros-upload[\w-]*\.(?:xiaohongshu\.com|xhscdn\.com)$/i.test(permit.uploadAddr) &&
            permit.token &&
            permit.fileIds?.[0],
        )
        const permit = permits.find(item => item.uploadAddr === 'ros-upload.xiaohongshu.com') || permits[0]
        if (!permit) throw new Error('缺少有效的上传地址和文件 ID')
        return { permit }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }, [])
    const permit = result?.permit
    const fileId = permit?.fileIds?.[0]
    if (
      !permit ||
      !/^ros-upload[\w-]*\.(?:xiaohongshu\.com|xhscdn\.com)$/i.test(permit.uploadAddr) ||
      !fileId ||
      !/^[\w./-]+$/.test(fileId) ||
      fileId.startsWith('/') ||
      fileId.split('/').includes('..')
    ) {
      throw new Error(`获取小红书图片上传凭证失败：${result?.error || '上传地址或文件 ID 无效'}`)
    }

    // 创作者页面只获取凭证，二进制上传交给有主机权限的扩展后台。
    try {
      return await this.withHeaderRules([sameSiteHeaders(`${BASE}/`, permit.uploadAddr)], async () => {
        const upload = await this.runtime.fetch(`https://${permit.uploadAddr}/${fileId}`, {
          method: 'PUT',
          credentials: 'omit',
          redirect: 'error',
          headers: {
            Authorization: permit.token,
            'Content-Type': mime,
            'x-cos-security-token': permit.token,
          },
          body: blob,
        })
        if (!upload.ok) throw new Error(`HTTP ${upload.status}`)
        return {
          fileId,
          url: upload.headers.get('x-ros-preview-url') || `https://ros-preview.xhscdn.com/${fileId}`,
          width,
          height,
        }
      })
    } catch (error) {
      throw new Error(`小红书图片文件上传失败：${errorMessage(error)}`)
    }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      const note = parseNote(article.markdown || '')
      if (note.textLength > MAX_LENGTH)
        throw new Error(`文章字数超出小红书限制：当前 ${note.textLength} 字，最多 ${MAX_LENGTH} 字`)
      const tab = await this.platformTab(EDITOR, true)
      const user = await this.getDraftUser(tab)
      if (!user) throw new Error('请先登录小红书创作者平台')
      const fileIds = new Map<string, string>()
      const richText = await note.toRichText(async src => {
        const image = await this.uploadNoteImage(src, tab)
        fileIds.set(image.url, image.fileId)
        return image
      }, options?.onImageProgress)
      const draftId = crypto.randomUUID()
      const draft = createNoteDraft(
        draftId,
        user.userId,
        article.title,
        richText,
        Object.fromEntries(fileIds),
      )
      const saved = await tab.tabs.executeScript(
        tab.id,
        (record: typeof draft) => {
          if (location.origin !== 'https://creator.xiaohongshu.com')
            throw new Error('请先登录小红书创作者平台')
          return new Promise<boolean>((resolve, reject) => {
            const request = indexedDB.open('draft-database-v1')
            let transaction: IDBTransaction | undefined
            let timedOut = false
            const timer = setTimeout(() => {
              timedOut = true
              transaction?.abort()
              reject(new Error('小红书草稿库响应超时'))
            }, 10000)
            request.onupgradeneeded = () => request.transaction?.abort()
            request.onerror = () => {
              clearTimeout(timer)
              reject(new Error('请打开小红书长文编辑器，初始化草稿库后重试'))
            }
            request.onsuccess = () => {
              const database = request.result
              if (timedOut) {
                database.close()
                return
              }
              const finish = (error?: Error) => {
                clearTimeout(timer)
                database.close()
                if (error) reject(error)
                else resolve(true)
              }
              try {
                transaction = database.transaction('article-draft', 'readwrite')
                transaction.oncomplete = () => finish()
                transaction.onabort = () => finish(transaction?.error || new Error('小红书草稿写入中止'))
                transaction.objectStore('article-draft').put(record)
              } catch {
                finish(new Error('请打开小红书长文编辑器，初始化草稿库后重试'))
              }
            }
          })
        },
        [draft],
      )
      if (!saved) throw new Error('小红书草稿写入失败')
      return this.createResult(true, {
        postId: draftId,
        postUrl: EDITOR,
        draftOnly: true,
        message: '请到「草稿箱 → 长文笔记」查看',
      })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
