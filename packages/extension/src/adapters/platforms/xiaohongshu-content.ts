import { parseMarkdownTree, type PublishOptions } from '@wechatsync/core'

interface RichNode {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: { type: string }[]
  content?: RichNode[]
}

export interface NoteImage {
  url: string
  fileId: string
  width: number
  height: number
}

type MarkdownTree = ReturnType<typeof parseMarkdownTree>
type Block = MarkdownTree['children'][number]
type Inline = Extract<Block, { type: 'paragraph' }>['children'][number]
type MarkdownNode = MarkdownTree | Block | Inline

export function parseNote(markdown: string) {
  const tree = parseMarkdownTree(markdown)
  const definitions = new Map(
    tree.children.flatMap(node =>
      node.type === 'definition' ? ([[node.identifier, node.url]] as const) : [],
    ),
  )

  const imageSource = (node: Inline) => {
    if (node.type === 'image') return node.url
    if (node.type === 'imageReference') return definitions.get(node.identifier)
  }
  const images = new Set<string>()
  let textLength = 0
  const visit = (node: MarkdownNode): void => {
    if (node.type === 'image' || node.type === 'imageReference') {
      const src = imageSource(node)
      if (src) images.add(src)
    } else if (node.type === 'text') {
      textLength += node.value.replace(/\s+/g, ' ').trim().length
    }
    if ('children' in node) (node.children as MarkdownNode[]).forEach(visit)
  }
  visit(tree)

  const toRichText = async (
    upload: (src: string) => Promise<NoteImage>,
    onProgress?: PublishOptions['onImageProgress'],
  ): Promise<RichNode> => {
    const uploaded = new Map<string, NoteImage>()
    let completed = 0
    for (const src of images) {
      try {
        uploaded.set(src, await upload(src))
      } catch (error) {
        throw new Error(`小红书正文第 ${completed + 1} 张图片处理失败：${(error as Error).message}`)
      }
      onProgress?.(++completed, images.size)
    }

    const text = (value: string): RichNode[] => (value ? [{ type: 'text', text: value }] : [])
    const inline = (nodes: Inline[]): RichNode[] =>
      nodes.flatMap(node => {
        switch (node.type) {
          case 'text':
          case 'inlineCode':
            return text(node.value)
          case 'strong':
            return inline(node.children).map(child => ({ ...child, marks: [{ type: 'highlight' }] }))
          case 'emphasis':
          case 'delete':
          case 'link':
          case 'linkReference':
            return inline(node.children)
          default:
            return []
        }
      })
    const paragraph = (content: RichNode[]): RichNode =>
      content.length ? { type: 'paragraph', content } : { type: 'paragraph' }

    const convertParagraph = (children: Inline[]): RichNode[] => {
      const blocks: RichNode[] = []
      let pending: Inline[] = []
      for (const child of children) {
        const src = imageSource(child)
        if (!src) {
          pending.push(child)
          continue
        }
        if (pending.length) blocks.push(paragraph(inline(pending)))
        pending = []
        const image = uploaded.get(src)
        if (image)
          blocks.push({
            type: 'image',
            attrs: {
              imgs: [
                {
                  src: image.url,
                  desc: '',
                  percent: 30,
                  width: 410,
                  height: image.width ? Math.round((410 * image.height) / image.width) : 0,
                },
              ],
            },
          })
      }
      if (pending.length) blocks.push(paragraph(inline(pending)))
      return blocks.length ? blocks : [paragraph([])]
    }

    const convert = (node: Block): RichNode[] => {
      switch (node.type) {
        case 'paragraph':
          return convertParagraph(node.children)
        case 'heading':
          return [
            {
              type: 'heading',
              attrs: { level: Math.min(node.depth, 3) },
              content: inline(node.children),
            },
          ]
        case 'blockquote':
          return [{ type: 'blockquote', content: node.children.flatMap(convert) }]
        case 'code':
          return [paragraph(text(node.value))]
        case 'list': {
          const items = node.children.map(item => {
            const content = item.children.flatMap(child => {
              if (child.type !== 'list') return convert(child)
              return child.children.flatMap(nested =>
                nested.children.flatMap(block => {
                  if (block.type === 'paragraph')
                    return [paragraph([...text('  • '), ...inline(block.children)])]
                  return convert(block)
                }),
              )
            })
            if (content[0]?.type !== 'paragraph') content.unshift(paragraph([]))
            return { type: 'listItem', content }
          })
          return node.ordered
            ? [{ type: 'orderedList', attrs: { start: node.start || 1, type: null }, content: items }]
            : [{ type: 'bulletList', content: items }]
        }
        case 'table':
          return node.children.map(row =>
            paragraph(
              text(
                row.children
                  .map(cell =>
                    inline(cell.children)
                      .map(child => child.text || '')
                      .join(''),
                  )
                  .join(' | '),
              ),
            ),
          )
        default:
          return []
      }
    }
    const content = tree.children.flatMap(convert)
    while (content[0]?.type === 'paragraph' && !content[0].content) content.shift()
    return { type: 'doc', content: content.length ? content : [paragraph([])] }
  }

  return { textLength, toRichText }
}
