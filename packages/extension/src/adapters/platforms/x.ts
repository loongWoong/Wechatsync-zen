import {
  markdownToDraft,
  parseMarkdownTree,
  type Article,
  type AuthResult,
  type PlatformMeta,
  type PreprocessConfig,
  type PublishOptions,
  type SyncResult,
} from '@wechatsync/core'
import { BrowserAdapter, errorMessage, sameSiteHeaders } from './browser-adapter'

const BASE = 'https://x.com'
const EDITOR = `${BASE}/compose/articles`
const MEDIA = 'https://upload.x.com/i/media/upload.json'
// X 网页客户端的公开应用标识，登录凭证仍由当前浏览器会话提供。
const WEB_CLIENT_TOKEN =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA'
const HEADER_RULES = [sameSiteHeaders(EDITOR), sameSiteHeaders(`${BASE}/`, 'upload.x.com')]

const fallbackQueryIds = {
  ArticleEntityDraftCreate: 't5-e2kJcCqqJ_MsZ0c07Rg',
  ArticleEntityUpdateTitle: '5wp_YbfxSfYJTiLWb4tYnA',
  ArticleEntityUpdateContent: 'IzVdegTuct9uoXRK5L93Qg',
}

type Operation = keyof typeof fallbackQueryIds

const PROFILE_FEATURES = {
  profile_label_improvements_pcf_label_in_post_enabled: true,
  responsive_web_profile_redirect_enabled: false,
  rweb_tipjar_consumption_enabled: true,
  verified_phone_label_enabled: false,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  responsive_web_graphql_timeline_navigation_enabled: true,
}

interface DraftRange {
  key: number
  length: number
  offset: number
}
interface DraftStyle {
  style: string
  length: number
  offset: number
}

interface DraftBlock {
  key: string
  type: string
  text: string
  data?: Record<string, unknown>
  entityRanges?: DraftRange[]
  inlineStyleRanges?: DraftStyle[]
}

interface XBlock {
  key: string
  type: string
  text: string
  data: Record<string, unknown>
  entity_ranges: DraftRange[]
  inline_style_ranges: DraftStyle[]
}

interface XEntity {
  type: string
  mutability: 'Immutable' | 'Mutable'
  data: Record<string, unknown>
}

const INLINE_STYLES: Record<string, string> = {
  BOLD: 'Bold',
  ITALIC: 'Italic',
  STRIKETHROUGH: 'Strikethrough',
}
const BLOCK_TYPES = new Set([
  'header-one',
  'header-two',
  'blockquote',
  'unordered-list-item',
  'ordered-list-item',
])

export class XAdapter extends BrowserAdapter {
  readonly meta: PlatformMeta = {
    id: 'x',
    name: 'X (Twitter)',
    icon: 'https://abs.twimg.com/favicons/twitter.3.ico',
    homepage: EDITOR,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig: Partial<PreprocessConfig> = { outputFormat: 'markdown' }

  private queryIds: Partial<Record<Operation, string>> = {}
  private queryRefresh?: Promise<void>

  private async getSessionCookies() {
    const cookies = await this.runtime.cookies.get('x.com')
    return {
      csrf: cookies.find(cookie => cookie.name === 'ct0')?.value,
      auth: cookies.find(cookie => cookie.name === 'auth_token')?.value,
      userId: cookies.find(cookie => cookie.name === 'twid')?.value.match(/(?:^|u(?:=|%3D))(\d+)$/i)?.[1],
    }
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      const { csrf, auth, userId } = await this.getSessionCookies()
      if (!csrf || !auth) return { isAuthenticated: false }
      const response = await this.runtime.fetch(`${BASE}/home`, { credentials: 'include' })
      if (response.status === 401 || /\/(?:login|i\/flow\/login)(?:[/?#]|$)/.test(response.url)) {
        return { isAuthenticated: false }
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const html = await response.text()
      const rawState = html.match(
        /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})(?=;\s*(?:window\.|<\/script>))/,
      )?.[1]
      if (!rawState) return { isAuthenticated: true, userId }
      const state = JSON.parse(rawState) as {
        entities?: {
          users?: { entities?: Record<string, { screen_name?: string; profile_image_url_https?: string }> }
        }
      }
      const user = userId ? state.entities?.users?.entities?.[userId] : undefined
      return {
        isAuthenticated: true,
        userId,
        username: user?.screen_name,
        avatar: user?.profile_image_url_https,
      }
    } catch (error) {
      return { isAuthenticated: false, error: errorMessage(error) }
    }
  }

  private async sessionHeaders(): Promise<Record<string, string>> {
    const { csrf, auth } = await this.getSessionCookies()
    if (!csrf || !auth) throw new Error('请先登录 X (Twitter)')
    return {
      Authorization: `Bearer ${WEB_CLIENT_TOKEN}`,
      'x-csrf-token': csrf,
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-client-language': 'en',
      'x-client-transaction-id': crypto.randomUUID().replace(/-/g, ''),
    }
  }

  private async refreshQueryIds(): Promise<void> {
    this.queryRefresh ??= (async () => {
      const pages = await Promise.allSettled(
        [EDITOR, `${BASE}/explore`, `${BASE}/?lang=en`].map(url => this.get<string>(url)),
      )
      const bundles = new Set(
        pages.flatMap(page =>
          page.status === 'fulfilled'
            ? page.value.match(
                /https:\/\/abs\.twimg\.com\/responsive-web\/client-web(?:-legacy)?\/[A-Za-z0-9.-]+\.js/g,
              ) || []
            : [],
        ),
      )
      const urls = [...bundles]
      const found: Partial<Record<Operation, string>> = {}
      const operations = Object.keys(fallbackQueryIds) as Operation[]
      for (let offset = 0; offset < urls.length; offset += 6) {
        const scripts = await Promise.allSettled(
          urls.slice(offset, offset + 6).map(url => this.get<string>(url)),
        )
        for (const script of scripts) {
          if (script.status !== 'fulfilled') continue
          for (const operation of operations) {
            const forward = new RegExp(
              `queryId\\s*:\\s*["']([\\w-]+)["']\\s*,\\s*operationName\\s*:\\s*["']${operation}["']`,
            )
            const reverse = new RegExp(
              `operationName\\s*:\\s*["']${operation}["']\\s*,\\s*queryId\\s*:\\s*["']([\\w-]+)["']`,
            )
            const id = (script.value.match(forward) ?? script.value.match(reverse))?.[1]
            if (id) found[operation] = id
          }
        }
        if (operations.every(operation => found[operation])) break
      }
      this.queryIds = found
    })().finally(() => {
      this.queryRefresh = undefined
    })
    await this.queryRefresh
  }

  private async graphql<T>(
    operation: Operation,
    variables: Record<string, unknown>,
    headers: Record<string, string>,
    retry = true,
  ): Promise<T> {
    const queryId = this.queryIds[operation] ?? fallbackQueryIds[operation]
    const response = await this.runtime.fetch(`${BASE}/i/api/graphql/${queryId}/${operation}`, {
      method: 'POST',
      credentials: 'include',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ variables, features: PROFILE_FEATURES, queryId }),
    })
    if (response.status === 404 && retry) {
      await this.refreshQueryIds()
      if (this.queryIds[operation] && this.queryIds[operation] !== queryId)
        return this.graphql(operation, variables, headers, false)
    }
    const { data, errors } = (await response.json()) as { data?: T; errors?: Array<{ message: string }> }
    if (!response.ok || errors?.length || !data)
      throw new Error(errors?.[0]?.message || `X 草稿请求失败 (HTTP ${response.status})`)
    return data
  }

  protected async uploadImageByUrl(
    src: string,
    headers?: Record<string, string>,
  ): Promise<{ url: string; attrs: Record<string, string> }> {
    if (!headers)
      return this.withHeaderRules(HEADER_RULES, async () =>
        this.uploadImageByUrl(src, await this.sessionHeaders()),
      )
    const blob = await this.downloadImage(src)
    const params = new URLSearchParams({
      command: 'INIT',
      total_bytes: String(blob.size),
      media_type: blob.type || 'image/jpeg',
      media_category: 'tweet_image',
    })
    const init = await this.runtime.fetch(`${MEDIA}?${params}`, {
      method: 'POST',
      credentials: 'include',
      headers,
    })
    const { media_id_string: id } = (await init.json()) as { media_id_string?: string }
    if (!init.ok || !id) throw new Error('图片上传初始化失败')

    const form = new FormData()
    form.append('media', blob, 'image.jpg')
    const append = await this.runtime.fetch(`${MEDIA}?command=APPEND&media_id=${id}&segment_index=0`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: form,
    })
    if (!append.ok) throw new Error('图片上传失败')
    const finalize = await this.runtime.fetch(`${MEDIA}?command=FINALIZE&media_id=${id}`, {
      method: 'POST',
      credentials: 'include',
      headers,
    })
    if (!finalize.ok || !(await finalize.json()).media_id_string) throw new Error('图片上传完成失败')
    return { url: id, attrs: { 'media-id': id } }
  }

  private async draftContent(
    markdown: string,
    headers: Record<string, string>,
    onProgress?: PublishOptions['onImageProgress'],
  ) {
    const tree = parseMarkdownTree(markdown)
    const definitions = new Map(
      tree.children.flatMap(node =>
        node.type === 'definition' ? ([[node.identifier, node.url]] as const) : [],
      ),
    )
    const images: Array<{ src: string; start: number; end: number }> = []
    type MarkdownNode =
      | typeof tree
      | (typeof tree.children)[number]
      | Extract<(typeof tree.children)[number], { type: 'paragraph' }>['children'][number]
    const visit = (node: MarkdownNode): void => {
      if (node.type === 'image' || node.type === 'imageReference') {
        const src = node.type === 'image' ? node.url : definitions.get(node.identifier)
        const start = node.position?.start.offset
        const end = node.position?.end.offset
        if (src && start !== undefined && end !== undefined) images.push({ src, start, end })
      }
      if ('children' in node) (node.children as MarkdownNode[]).forEach(visit)
    }
    visit(tree)
    const marker = `XIMG${crypto.randomUUID().replace(/-/g, '')}`
    const urls = [...new Set(images.map(image => image.src))]
    const media = new Map<string, string>()
    for (const [index, src] of urls.entries()) {
      const image = await this.uploadImageByUrl(src, headers)
      media.set(src, image.url)
      onProgress?.(index + 1, urls.length)
    }

    let source = ''
    let cursor = 0
    for (const [index, image] of images.entries()) {
      source += markdown.slice(cursor, image.start) + `\n\n${marker}${index}\n\n`
      cursor = image.end
    }
    source += markdown.slice(cursor)
    const draft = JSON.parse(markdownToDraft(source)) as {
      blocks: DraftBlock[]
      entityMap: Record<string, { type: string; data: { url?: string; href?: string } }>
    }
    const entities: { key: string; value: XEntity }[] = []
    const addEntity = (value: XEntity) => {
      const key = entities.length
      entities.push({ key: String(key), value })
      return key
    }
    const linkKeys = new Map<number, number>()
    for (const [key, entity] of Object.entries(draft.entityMap)) {
      if (entity.type.toUpperCase() !== 'LINK') continue
      linkKeys.set(
        Number(key),
        addEntity({
          type: 'LINK',
          mutability: 'Mutable',
          data: { url: entity.data.url || entity.data.href || '' },
        }),
      )
    }

    let localMediaId = 0
    const blocks: XBlock[] = draft.blocks.map(block => {
      const output: XBlock = {
        key: block.key || crypto.randomUUID().slice(0, 5),
        type: 'unstyled',
        text: block.text,
        data: block.data || {},
        entity_ranges: [],
        inline_style_ranges: [],
      }
      const atomic = (entity: XEntity, text = ' '): XBlock => ({
        ...output,
        type: 'atomic',
        text,
        data: {},
        entity_ranges: [{ key: addEntity(entity), offset: 0, length: text.length }],
      })
      if (block.text.startsWith(marker)) {
        const image = images[Number(block.text.slice(marker.length))]
        const mediaId = image && media.get(image.src)
        if (mediaId)
          return atomic({
            type: 'MEDIA',
            mutability: 'Immutable',
            data: {
              entity_key: crypto.randomUUID(),
              media_items: [
                { local_media_id: ++localMediaId, media_category: 'DraftTweetImage', media_id: mediaId },
              ],
            },
          })
      }
      if (block.type === 'code-block') {
        return atomic({
          type: 'MARKDOWN',
          mutability: 'Mutable',
          data: { markdown: '\x60\x60\x60\n' + block.text + '\n\x60\x60\x60' },
        })
      }
      if (
        ['hr', 'horizontal-rule'].includes(block.type) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(block.text.trim())
      ) {
        return atomic({ type: 'DIVIDER', mutability: 'Immutable', data: {} })
      }
      const latex = block.text.trim().match(/^\$\$([\s\S]+)\$\$$/)
      if (latex) return atomic({ type: 'LATEX', mutability: 'Immutable', data: {} }, latex[1].trim())
      if (BLOCK_TYPES.has(block.type)) output.type = block.type
      else if (block.type.startsWith('header-')) output.type = 'header-two'
      output.entity_ranges = (block.entityRanges || []).flatMap(range => {
        const key = linkKeys.get(range.key)
        return key === undefined ? [] : [{ ...range, key }]
      })
      output.inline_style_ranges = (block.inlineStyleRanges || []).flatMap(range => {
        const style = INLINE_STYLES[range.style.toUpperCase()]
        return style ? [{ ...range, style }] : []
      })
      return output
    })
    if (!blocks.length)
      blocks.push({
        key: crypto.randomUUID().slice(0, 5),
        type: 'unstyled',
        text: '',
        data: {},
        entity_ranges: [],
        inline_style_ranges: [],
      })
    return { blocks, entity_map: entities }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    try {
      return await this.withHeaderRules(HEADER_RULES, async () => {
        const headers = await this.sessionHeaders()
        const contentState = await this.draftContent(article.markdown, headers, options?.onImageProgress)
        const draft = await this.graphql<{
          articleentity_create_draft?: { article_entity_results?: { result?: { rest_id?: string } } }
        }>('ArticleEntityDraftCreate', { title: '', content_state: { blocks: [], entity_map: [] } }, headers)
        const postId = draft.articleentity_create_draft?.article_entity_results?.result?.rest_id
        if (!postId) throw new Error('创建草稿失败')
        await this.graphql(
          'ArticleEntityUpdateTitle',
          { articleEntityId: postId, title: article.title },
          headers,
        )
        await this.graphql(
          'ArticleEntityUpdateContent',
          { article_entity: postId, content_state: contentState },
          headers,
        )
        return this.createResult(true, { postId, postUrl: `${EDITOR}/edit/${postId}`, draftOnly: true })
      })
    } catch (error) {
      return this.createResult(false, { error: errorMessage(error) })
    }
  }
}
