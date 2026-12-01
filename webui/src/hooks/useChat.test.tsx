// @vitest-environment jsdom
/** useChat's Pi runtime lifecycle and UI event adaptation. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { runPiAgent, type PiRun } from '../api/piAgent'
import { useChat } from './useChat'

type HookApi = ReturnType<typeof useChat>
type PiArgs = Parameters<typeof runPiAgent>[0]

const pi = vi.hoisted(() => ({ start: vi.fn() }))
vi.mock('../api/piAgent', () => ({ runPiAgent: pi.start }))

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

let currentRun: { args: PiArgs; deferred: Deferred<string>; cancel: ReturnType<typeof vi.fn> } | undefined
function startRun(args: PiArgs): PiRun {
  const pending = deferred<string>()
  const cancel = vi.fn()
  currentRun = { args, deferred: pending, cancel }
  return { promise: pending.promise, cancel }
}

/** 极简 hook 挂载壳 */
function mountHook(use: () => HookApi): { api: HookApi; unmount: () => void } {
  let captured: HookApi | null = null
  function Probe(): ReactElement {
    captured = use()
    return createElement('div')
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  act(() => root.render(createElement(Probe)))
  return {
    get api() {
      if (!captured) throw new Error('hook not rendered')
      return captured
    },
    unmount: () => act(() => root.unmount()),
  }
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.clearAllMocks()
  currentRun = undefined
  pi.start.mockImplementation(startRun)
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('useChat Pi runtime', () => {
  it('streams text and resolves a completed assistant message', async () => {
    const h = mountHook(useChat)
    await act(async () => h.api.send('你好', {}))
    const assistant = h.api.messages.at(-1)
    expect(assistant?.streaming).toBe(true)
    expect(pi.start).toHaveBeenCalledWith(expect.objectContaining({ userText: '你好' }))

    act(() => currentRun!.args.onText?.('第一段。'))
    act(() => currentRun!.args.onText?.('第一段。第二段。'))
    expect(h.api.messages.at(-1)?.content).toBe('第一段。第二段。')

    await act(async () => currentRun!.deferred.resolve('第一段。第二段。'))
    expect(h.api.busy).toBe(false)
    expect(h.api.messages.at(-1)).toMatchObject({
      streaming: false,
      content: '第一段。第二段。',
    })
    h.unmount()
  })

  it('maps tool execution lifecycle into the existing step card data', async () => {
    const h = mountHook(() => useChat('/work/novel', 'novel'))
    await act(async () => h.api.send('检查资料', { providerId: 'provider-1' }))
    expect(pi.start).toHaveBeenCalledWith(expect.objectContaining({
      workspaceRoot: '/work/novel',
      kind: 'novel',
      providerId: 'provider-1',
    }))

    act(() => currentRun!.args.onTool?.({
      actionId: 'call-1', step: 1, tool: 'fs_read_text', phase: 'start', args: { path: 'concept/cast.md' },
    }))
    act(() => currentRun!.args.onTool?.({
      actionId: 'call-1', step: 1, tool: 'fs_read_text', phase: 'finish',
      args: { path: 'concept/cast.md' }, result: { text: 'A\nB' }, ok: true, durationMs: 12,
    }))
    expect(h.api.messages.at(-1)?.steps?.[0]).toMatchObject({
      actionId: 'call-1', tool: 'fs_read_text', phase: 'finish', ok: true,
      readPath: 'concept/cast.md', readLines: 2, readChars: 3, readPreview: 'A\nB', durationMs: 12,
    })
    h.unmount()
  })

  it('localizes runtime errors and terminates without a stream completion event', async () => {
    const h = mountHook(useChat)
    await act(async () => h.api.send('hi', {}))
    await act(async () => currentRun!.deferred.reject(new Error('no API key configured')))
    expect(h.api.busy).toBe(false)
    expect(h.api.messages.at(-1)?.failed).toContain('未配置 API Key')
    h.unmount()
  })

  it('cancel marks the response stopped and aborts the Pi run', async () => {
    const h = mountHook(() => useChat('/screenplay', 'screenplay'))
    await act(async () => h.api.send('读场次', {}))
    act(() => currentRun!.args.onText?.('部分输出'))
    act(() => h.api.cancel())
    expect(currentRun?.cancel).toHaveBeenCalledOnce()
    expect(h.api.busy).toBe(false)
    expect(h.api.messages.at(-1)).toMatchObject({ content: '部分输出', stopped: true, streaming: false })
    expect(pi.start).toHaveBeenCalledWith(expect.objectContaining({ kind: 'screenplay' }))
    h.unmount()
  })

  it('empty text does not start a run and restore loads saved history', async () => {
    const h = mountHook(useChat)
    await act(async () => h.api.send('   ', {}))
    expect(pi.start).not.toHaveBeenCalled()
    act(() => h.api.restore([
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
    ]))
    expect(h.api.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(h.api.messages[0].content).toBe('旧问题')
    h.unmount()
  })

  it('clear resets busy and messages', async () => {
    const h = mountHook(useChat)
    await act(async () => h.api.send('q', {}))
    act(() => h.api.clear())
    expect(h.api.messages).toHaveLength(0)
    expect(h.api.busy).toBe(false)
    expect(currentRun?.cancel).toHaveBeenCalledOnce()
    h.unmount()
  })
})

describe('localizeError', () => {
  it('maps common provider and workspace errors', async () => {
    const { localizeError } = await import('./useChat')
    expect(localizeError('request failed: no API key configured')).toContain('未配置 API Key')
    expect(localizeError('http 401: unauthorized')).toContain('无效或已过期')
    expect(localizeError('workspace not set')).toContain('尚未打开')
    expect(localizeError('http 502 bad gateway')).toContain('服务端错误')
  })

  it('passes unknown errors through', async () => {
    const { localizeError } = await import('./useChat')
    expect(localizeError('something totally custom')).toBe('something totally custom')
  })
})
