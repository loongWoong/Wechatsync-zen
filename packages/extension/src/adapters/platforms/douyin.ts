import {
  crc32,
  signAWS4,
  type Article,
  type AuthResult,
  type PlatformMeta,
  type PreprocessConfig,
  type PublishOptions,
  type SyncResult,
} from '@wechatsync/core'
import { BrowserAdapter, errorMessage, sameSiteHeaders } from './browser-adapter'

const BASE = 'https://creator.douyin.com'
const EDITOR = `${BASE}/creator-micro/content/post/article`
const IMAGE_SERVICE_ID = 'jm8ajry58r'
const APP_ID = '1128'
const MAX_LENGTH = 8000
const HEADERS = [
  sameSiteHeaders(`${BASE}/`, 'imagex.bytedanceapi.com'),
  sameSiteHeaders(`${BASE}/`, 'tos-hl-x.snssdk.com'),
]

interface ImageCredentials {
  AccessKeyID: string
  SecretAccessKey: string
  SessionToken: string
}

interface UploadAddress {
  StoreInfos: Array<{ StoreUri: string; Auth: string }>
  UploadHosts: string[]
  SessionKey: string
}

type VideoImage = { key: string; value: { url: string; width: number; height: number } }

export class DouyinAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'douyin',
    name: '抖音图文',
    icon: 'https://lf1-cdn-tos.bytegoofy.com/goofy/ies/douyin_web/public/favicon.ico',
    homepage: BASE,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = { outputFormat: 'markdown' }

  async checkAuth(): Promise<AuthResult> {
    try {
      const cookies = await this.runtime.cookies.get('.douyin.com')
      return {
        isAuthenticated: cookies.some(
          cookie => cookie.name === 'passport_assist_user' && Boolean(cookie.value),
        ),
      }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  private async getUploadCredentials(): Promise<ImageCredentials> {
    const result = await this.fetchInTab<{ status_code: number; auth?: string }>(
      `${BASE}/web/api/media/upload/auth/v5/?aid=${APP_ID}`,
      {},
      EDITOR,
    )
    if (result.status_code !== 0 || !result.auth) throw new Error('获取上传凭证失败')
    const credentials = JSON.parse(result.auth) as ImageCredentials
    if (!credentials.AccessKeyID || !credentials.SecretAccessKey || !credentials.SessionToken)
      throw new Error('上传凭证无效')
    return credentials
  }

  private async imageApi<T>(
    action: string,
    credentials: ImageCredentials,
    payload?: Record<string, string>,
  ): Promise<T> {
    const url = `https://imagex.bytedanceapi.com/?Action=${action}&Version=2018-08-01&ServiceId=${IMAGE_SERVICE_ID}`
    const method = payload ? 'POST' : 'GET'
    const body = payload && JSON.stringify(payload)
    const { headers } = await signAWS4({
      method,
      url,
      body,
      accessKeyId: credentials.AccessKeyID,
      secretAccessKey: credentials.SecretAccessKey,
      securityToken: credentials.SessionToken,
      region: 'cn-north-1',
      service: 'imagex',
    })
    if (body) headers['Content-Type'] = 'application/json'
    const response = await this.runtime.fetch(url, { method, body, headers, credentials: 'omit' })
    if (!response.ok) throw new Error(`抖音图片服务请求失败 (HTTP ${response.status})`)
    const { Result } = (await response.json()) as { Result?: T }
    if (!Result) throw new Error(`抖音图片服务请求失败 (${action})`)
    return Result
  }

  private async uploadDraftImage(src: string, credentials: ImageCredentials): Promise<VideoImage> {
    const blob = await this.downloadImage(src)
    const { UploadAddress: address } = await this.imageApi<{ UploadAddress?: UploadAddress }>(
      'ApplyImageUpload',
      credentials,
    )
    const store = address?.StoreInfos?.[0]
    const hostname = address?.UploadHosts?.[0]
    if (!address || !store?.StoreUri || !hostname) throw new Error('图片上传地址无效')
    const upload = await this.runtime.fetch(`https://${hostname}/${store.StoreUri}`, {
      method: 'PUT',
      credentials: 'omit',
      headers: {
        Authorization: store.Auth,
        'Content-Type': blob.type || 'application/octet-stream',
        'Content-CRC32': crc32(new Uint8Array(await blob.arrayBuffer())),
      },
      body: blob,
    })
    if (!upload.ok) throw new Error(`图片上传失败 (HTTP ${upload.status})`)
    const { PluginResult } = await this.imageApi<{
      PluginResult?: Array<{ ImageWidth?: number; ImageHeight?: number }>
    }>('CommitImageUpload', credentials, { SessionKey: address.SessionKey })
    const { url } = await this.fetchInTab<{ url?: { url_list?: string[] } }>(
      `${BASE}/aweme/v1/creator/get/url/?uri=${encodeURIComponent(store.StoreUri)}&aid=${APP_ID}`,
      {},
      EDITOR,
    )
    const preview = url?.url_list?.[0]
    if (!preview) throw new Error('获取图片预览地址失败')
    return {
      key: store.StoreUri,
      value: {
        url: preview,
        width: PluginResult?.[0]?.ImageWidth || 0,
        height: PluginResult?.[0]?.ImageHeight || 0,
      },
    }
  }

  protected async uploadImageByUrl(src: string) {
    return this.withHeaderRules(HEADERS, async () => {
      const image = await this.uploadDraftImage(src, await this.getUploadCredentials())
      return { url: image.key }
    })
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      return await this.withHeaderRules(HEADERS, async () => {
        const imageInfo: VideoImage[] = []
        let credentials: ImageCredentials | undefined
        const markdown = await this.processImages(
          article.markdown,
          async src => {
            credentials ??= await this.getUploadCredentials()
            const image = await this.uploadDraftImage(src, credentials)
            imageInfo.push(image)
            return { url: image.key }
          },
          {
            skipPatterns: ['douyin.com', 'snssdk.com', 'byteimg.com', 'bytedanceapi.com', IMAGE_SERVICE_ID],
            onProgress: options?.onImageProgress,
          },
        )
        const creationId = `${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}${Date.now()}`
        const initTimestamp = Math.floor(Date.now() / 1000)
        const result = await this.fetchInTab<{ status_code: number; status_msg?: string }>(
          `${BASE}/web/api/media/aweme/draft?aid=${APP_ID}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              item: {
                common: {
                  draft: {
                    title: article.title,
                    description: '',
                    long_article: markdown.slice(0, MAX_LENGTH),
                    image_info: imageInfo,
                    head_poster: '',
                    text_extra: '[]',
                    visibility_type: 0,
                    timing: 0,
                    creation_id: creationId,
                    init_timestamp: initTimestamp,
                    req_type: 0,
                  },
                },
                cover: {},
              },
            }),
          },
          EDITOR,
        )
        if (result.status_code !== 0) throw new Error(result.status_msg || '保存草稿失败')
        return this.createResult(true, {
          postUrl: `${EDITOR}?enter_from=draft&creation_id=${creationId}&init_timestamp=${initTimestamp}`,
          draftOnly: true,
          message: markdown.length > MAX_LENGTH ? '内容已截断至 8000 字（抖音图文字数限制）' : undefined,
        })
      })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
