import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runPiAgent, runPiCompletion, type PiToolEvent } from './piAgent'
import type { PiRuntimeConfig } from './backend'

const config = (kind: 'OpenAICompatible' | 'Anthropic' = 'OpenAICompatible'): PiRuntimeConfig => ({
  provider: { id: 'local', kind, modelName: 'test-model', baseUrl: 'https://provider.invalid/v1' },
  systemPrompt: '使用原生工具。<work-context>雪夜</work-context><long-term-memory>林照左手有伤</long-term-memory>',
  tools: ['fs_read_text', 'fs_write_text', 'memory_search', 'memory_upsert'],
  temperature: 0.7,
  maxTokens: 32000,
})

function json(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
}

/** Split even inside UTF-8 code points to exercise the official provider adapter. */
function sse(text: string) {
  const bytes = new TextEncoder().encode(text)
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.slice(i, i + 17))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

function openai(delta: object, finish: string | null = 'stop') {
  return `data: ${JSON.stringify({ id: 'response-1', model: 'test-model', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
    + (finish ? `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\ndata: [DONE]\n\n` : '')
}

function toolCall(name: string, args: object, id = 'tool-1') {
  return openai({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
}

function anthropic(tool: boolean) {
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'test-model', stop_reason: null, stop_sequence: null, usage: { input_tokens: 4, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: tool ? { type: 'tool_use', id: 'tool-ant', name: 'fs_read_text', input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: '{"path":"concept/cast.md"}' } : { type: 'text_delta', text: '已核对人物。' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } },
    { type: 'message_stop' },
  ]
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

type WireRequest = { providerId: string; model: string; kind: string; body: Record<string, unknown>; headers: Record<string, string> }
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>

beforeEach(() => {
  fetcher = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetcher)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('Pi Agent with official provider adapters', () => {
  it('runs native OpenAI tools, returns Rust tool results to the model, and renders text', async () => {
    const calls: WireRequest[] = []
    const tools: PiToolEvent[] = []
    let runtimeArgs: unknown
    let bridgeArgs: unknown
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('agent_runtime_config')) {
        runtimeArgs = JSON.parse(String(init?.body))
        return json({ ok: config() })
      }
      if (url.endsWith('agent_tool_call')) {
        bridgeArgs = JSON.parse(String(init?.body))
        return json({ ok: { text: '林照：左手旧伤。' } })
      }
      expect(url).toBe('/api/pi/stream')
      calls.push(JSON.parse(String(init?.body)))
      return calls.length === 1 ? sse(toolCall('fs_read_text', { path: 'concept/cast.md' })) : sse(openai({ content: '人物状态一致。' }))
    })
    const onText = vi.fn()
    const run = runPiAgent({ workspaceRoot: 'D:/works/snow', userText: '核对人物', history: [{ role: 'user', content: '前情' }, { role: 'assistant', content: '前答' }], onText, onTool: (event) => tools.push(event) })
    await expect(run.promise).resolves.toBe('人物状态一致。')
    expect(runtimeArgs).toEqual({ workspaceRoot: 'D:/works/snow', completion: false })
    expect(bridgeArgs).toEqual({ workspaceRoot: 'D:/works/snow', name: 'fs_read_text', args: { path: 'concept/cast.md' } })
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ providerId: 'local', model: 'test-model', kind: 'OpenAICompatible' })
    expect(calls[0].body).toHaveProperty('tools')
    expect(JSON.stringify(calls[0].body)).toContain('long-term-memory')
    expect(calls[1].body.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', tool_call_id: 'tool-1', content: expect.stringContaining('左手旧伤') }),
    ]))
    expect(tools).toMatchObject([
      { actionId: 'tool-1', step: 1, phase: 'start', args: { path: 'concept/cast.md' } },
      { actionId: 'tool-1', step: 1, phase: 'finish', args: { path: 'concept/cast.md' }, ok: true, result: { text: '林照：左手旧伤。' } },
    ])
    expect(onText).toHaveBeenLastCalledWith('人物状态一致。')
    expect(calls.every((call) => !('authorization' in call.headers) && !('x-api-key' in call.headers))).toBe(true)
  })

  it('adapts Anthropic tool_use/tool_result through the same Pi loop', async () => {
    const calls: WireRequest[] = []
    fetcher.mockImplementation(async (input, init) => {
      if (String(input).endsWith('agent_runtime_config')) return json({ ok: config('Anthropic') })
      if (String(input).endsWith('agent_tool_call')) return json({ ok: { text: '人物资料' } })
      calls.push(JSON.parse(String(init?.body)))
      return sse(anthropic(calls.length === 1))
    })
    await expect(runPiAgent({ workspaceRoot: '/work', userText: '核对' }).promise).resolves.toBe('已核对人物。')
    expect(calls).toHaveLength(2)
    expect(JSON.stringify(calls[1].body.messages)).toContain('tool_result')
    expect(JSON.stringify(calls[1].body.messages)).toContain('tool-ant')
  })

  it('lets Pi report failed tools and recover without marking their step successful', async () => {
    let requests = 0
    const tools: PiToolEvent[] = []
    fetcher.mockImplementation(async (input) => {
      if (String(input).endsWith('agent_runtime_config')) return json({ ok: config() })
      if (String(input).endsWith('agent_tool_call')) return json({ err: '文件不存在' })
      return ++requests === 1 ? sse(toolCall('fs_read_text', { path: 'missing.md' })) : sse(openai({ content: '资料缺失，请补充。' }))
    })
    await expect(runPiAgent({ workspaceRoot: '/work', userText: '读取', onTool: (event) => tools.push(event) }).promise).resolves.toContain('资料缺失')
    expect(tools.at(-1)).toMatchObject({ phase: 'finish', ok: false, result: { error: '文件不存在' } })
  })

  it('stops before provider startup even if runtime configuration has not settled', async () => {
    fetcher.mockImplementation(() => new Promise(() => {}))
    const run = runPiCompletion({ system: '只写正文', user: '开始' })
    const result = expect(run.promise).rejects.toMatchObject({ name: 'AbortError' })
    run.cancel()
    await result
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })

  it('aborts the provider stream and retains partial text only as a failed run', async () => {
    let providerSignal: AbortSignal | undefined
    let seenText!: () => void
    const firstText = new Promise<void>((resolve) => { seenText = resolve })
    fetcher.mockImplementation(async (input, init) => {
      if (String(input).endsWith('agent_runtime_config')) return json({ ok: config() })
      providerSignal = init?.signal ?? undefined
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(openai({ content: '半截输出' }, null)))
          providerSignal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true })
        },
      }), { headers: { 'content-type': 'text/event-stream' } })
    })
    const run = runPiCompletion({ system: '写作', user: '开始', onText: seenText })
    await firstText
    run.cancel()
    await expect(run.promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(providerSignal?.aborted).toBe(true)
  })

  it('rejects a truncated stream instead of accepting a partial draft', async () => {
    fetcher.mockImplementation(async (input) => String(input).endsWith('agent_runtime_config')
      ? json({ ok: config() }) : sse(openai({ content: '半截正文' }, null)))
    await expect(runPiCompletion({ system: '写作', user: '开始' }).promise).rejects.toThrow()
  })

  it('continues a length-limited response without inserting a paragraph or repeating text', async () => {
    const calls: WireRequest[] = []
    fetcher.mockImplementation(async (input, init) => {
      if (String(input).endsWith('agent_runtime_config')) return json({ ok: { ...config(), tools: [] } })
      calls.push(JSON.parse(String(init?.body)))
      return calls.length === 1
        ? sse(openai({ content: '风雪停了，' }, 'length'))
        : sse(openai({ content: '他推门而出。' }))
    })
    await expect(runPiCompletion({ system: '写作', user: '开始' }).promise).resolves.toBe('风雪停了，他推门而出。')
    expect(calls).toHaveLength(2)
    expect(JSON.stringify(calls[1].body.messages)).toContain('从刚才中断处继续')
  })

  it('propagates provider errors instead of treating them as empty successful completions', async () => {
    fetcher.mockImplementation(async (input) => String(input).endsWith('agent_runtime_config')
      ? json({ ok: config() })
      : new Response('{"error":{"message":"invalid API key"}}', { status: 401, headers: { 'content-type': 'application/json' } }))
    await expect(runPiCompletion({ system: '写作', user: '开始' }).promise).rejects.toThrow('invalid API key')
  })

  it('uses no tools for concurrent Studio completions and keeps their results separate', async () => {
    fetcher.mockImplementation(async (input, init) => {
      if (String(input).endsWith('agent_runtime_config')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ completion: true })
        return json({ ok: { ...config(), tools: [], systemPrompt: '' } })
      }
      const call: WireRequest = JSON.parse(String(init?.body))
      expect(call.body.tools).toBeUndefined()
      const messages = call.body.messages as Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>
      const content = messages.at(-1)?.content
      const prompt = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((part) => part.text ?? '').join('')
          : ''
      return sse(openai({ content: `完成：${prompt}` }))
    })
    const runs = ['A', 'B', 'C'].map((user) => runPiCompletion({ system: '只写正文', user }))
    await expect(Promise.all(runs.map((run) => run.promise))).resolves.toEqual(['完成：A', '完成：B', '完成：C'])
  })

  it('times out a pending startup and aborts its request', async () => {
    vi.useFakeTimers()
    fetcher.mockImplementation(() => new Promise(() => {}))
    const run = runPiAgent({ userText: '开始', timeoutMs: 100 })
    const result = expect(run.promise).rejects.toThrow('超时')
    await vi.advanceTimersByTimeAsync(100)
    await result
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })
})
