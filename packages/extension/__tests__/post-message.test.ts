import { describe, it, expect } from 'vitest'
import { parseExtensionMessage, isFromExtensionFrame } from '../src/lib/postMessage'

function makeEvent(data: unknown, source: unknown = null, origin = ''): MessageEvent {
  return { data, source, origin } as unknown as MessageEvent
}

function makeFrame(contentWindow: unknown): HTMLIFrameElement {
  return { contentWindow } as unknown as HTMLIFrameElement
}

describe('parseExtensionMessage', () => {
  it('忽略页面脚本的非 JSON 文本（如 [tea-sdk]ready）', () => {
    expect(parseExtensionMessage(makeEvent('[tea-sdk]ready'))).toBeNull()
    expect(parseExtensionMessage(makeEvent(''))).toBeNull()
    expect(parseExtensionMessage(makeEvent('   '))).toBeNull()
  })

  it('忽略损坏的 JSON，不抛异常', () => {
    expect(parseExtensionMessage(makeEvent('{"type":'))).toBeNull()
    expect(parseExtensionMessage(makeEvent('{not-json}'))).toBeNull()
  })

  it('解析 JSON 对象消息', () => {
    expect(parseExtensionMessage(makeEvent('{"type":"START_SYNC","syncId":"a1"}'))).toEqual({
      type: 'START_SYNC',
      syncId: 'a1',
    })
  })

  it('原样透传对象消息', () => {
    const message = { type: 'CLOSE_EDITOR' }
    expect(parseExtensionMessage(makeEvent(message))).toBe(message)
  })

  it('忽略数字、null、undefined', () => {
    expect(parseExtensionMessage(makeEvent(42))).toBeNull()
    expect(parseExtensionMessage(makeEvent(null))).toBeNull()
    expect(parseExtensionMessage(makeEvent(undefined))).toBeNull()
  })
})

describe('isFromExtensionFrame', () => {
  it('匹配 iframe 自身窗口', () => {
    const win = {}
    const event = makeEvent('{}', win)
    expect(isFromExtensionFrame(event, makeFrame(win))).toBe(true)
  })

  it('通过扩展 origin 兜底匹配', () => {
    const event = makeEvent('{}', null, 'chrome-extension://mock-id')
    expect(isFromExtensionFrame(event, makeFrame({}))).toBe(true)
  })

  it('拒绝宿主页面脚本的消息', () => {
    const event = makeEvent('{}', {}, 'https://example.com')
    expect(isFromExtensionFrame(event, makeFrame({}))).toBe(false)
  })

  it('没有 iframe 时返回 false', () => {
    expect(isFromExtensionFrame(makeEvent('{}'), null)).toBe(false)
  })
})