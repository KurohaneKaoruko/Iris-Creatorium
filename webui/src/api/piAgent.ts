/**
 * Pi Agent browser runtime.
 *
 * Pi owns the conversation/tool-call loop in the Web UI. Provider requests
 * are redirected to the local Rust proxy, so credentials remain in Rust;
 * filesystem and memory tools are also executed by Rust through one scoped
 * RPC boundary.
 */
import { Agent, type AgentTool, type StreamFn } from '@earendil-works/pi-agent-core'
import { lazyStream } from '@earendil-works/pi-ai'
import {
  type JsonValue,
  type Message,
  type Model,
  type Usage,
} from '@earendil-works/pi-ai'
import { agentRuntimeConfig, agentToolCall, type PiRuntimeConfig } from './backend'
import { API_BASE } from './rpc'

export type PiHistoryMessage = { role: 'user' | 'assistant'; content: string }

export type PiToolEvent = {
  actionId: string
  step: number
  tool: string
  phase: 'start' | 'finish'
  args: Record<string, JsonValue>
  result?: JsonValue
  ok?: boolean
  durationMs?: number
}

export type PiRun = {
  promise: Promise<string>
  cancel: () => void
}

type AgentKind = 'novel' | 'screenplay'
type ConfiguredProvider = PiRuntimeConfig['provider']

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const DEFAULT_MODEL_BASE = 'https://api.openai.com/v1'

function normalizeBaseUrl(provider: ConfiguredProvider): string {
  const configured = provider.baseUrl.trim()
  const fallback = provider.kind === 'Anthropic' ? 'https://api.anthropic.com' : DEFAULT_MODEL_BASE
  return (configured || fallback).replace(/\/(?:chat\/completions|messages)\/?$/, '')
}

function modelFor(provider: ConfiguredProvider): Model<'openai-completions' | 'anthropic-messages'> {
  const base = {
    id: provider.modelName,
    name: provider.modelName,
    provider: provider.id,
    baseUrl: normalizeBaseUrl(provider),
    input: ['text' as const],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 32_000,
  }
  return provider.kind === 'Anthropic'
    ? { ...base, api: 'anthropic-messages' }
    : { ...base, api: 'openai-completions' }
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {}
  const out: Record<string, string> = {}
  new Headers(headers).forEach((value, key) => {
    if (key === 'anthropic-beta' || key === 'x-session-id' || key === 'x-session-affinity') out[key] = value
  })
  return out
}

/** Replace the provider adapter's network request with the local credential proxy. */
function proxyFetch(provider: ConfiguredProvider): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawBody = init?.body
    const body = typeof rawBody === 'string' ? JSON.parse(rawBody) : await new Request(input, init).json()
    const response = await fetch(`${API_BASE}/api/pi/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: provider.id, model: provider.modelName, kind: provider.kind, body, headers: headerRecord(init?.headers) }),
      signal: init?.signal,
    })
    // Keep the adapter's normal response parsing/error handling intact. The
    // request URL is deliberately ignored; the Rust proxy chooses the endpoint.
    return response
  }
}

function streamFor(provider: ConfiguredProvider, config: PiRuntimeConfig): StreamFn {
  const fetcher = proxyFetch(provider)
  return (model, context, options) => lazyStream(model, async () => {
    const requestOptions = {
      ...options,
      apiKey: 'pi-local-proxy',
      fetch: fetcher,
      maxTokens: config.maxTokens,
      temperature: config.temperature ?? undefined,
      maxRetries: 0,
      disableContinuation: true,
    }
    if (provider.kind === 'Anthropic') {
      const { streamSimple } = await import('@earendil-works/pi-ai/api/anthropic-messages')
      return streamSimple(model as Model<'anthropic-messages'>, context, requestOptions)
    }
    const { streamSimple } = await import('@earendil-works/pi-ai/api/openai-completions')
    return streamSimple(model as Model<'openai-completions'>, context, requestOptions)
  }, undefined, options?.signal)
}

function textMessage(role: 'user' | 'assistant', content: string, provider: ConfiguredProvider): Message {
  if (role === 'user') return { role, content, timestamp: Date.now() }
  const model = modelFor(provider)
  return {
    role,
    content: [{ type: 'text', text: content }],
    api: model.api,
    provider: provider.id,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason: 'stop',
    timestamp: Date.now(),
  }
}

function objectSchema(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

const path = { type: 'string', description: '工作区内相对路径' }
const text = { type: 'string', description: '文本内容' }

const TOOL_DEFINITIONS: Array<{ name: string; label: string; description: string; parameters: object }> = [
  { name: 'fs_read_text', label: '读取文件', description: '读取工作区内一个文本文件。', parameters: objectSchema({ path }, ['path']) },
  { name: 'fs_list_dir', label: '列出目录', description: '列出工作区内目录的直接子项。', parameters: objectSchema({ path: { ...path, description: '目录相对路径，根目录传空字符串' } }) },
  { name: 'fs_exists', label: '检查路径', description: '检查工作区内路径是否存在及其类型。', parameters: objectSchema({ path }, ['path']) },
  { name: 'fs_create_dir', label: '创建目录', description: '在工作区内创建目录。', parameters: objectSchema({ path }, ['path']) },
  { name: 'fs_create_file', label: '创建文件', description: '在工作区内创建空文件（已存在时不覆盖）。', parameters: objectSchema({ path }, ['path']) },
  { name: 'fs_delete_entry', label: '删除路径', description: '删除工作区内文件或目录。执行前确认目标。', parameters: objectSchema({ path }, ['path']) },
  { name: 'fs_rename_entry', label: '重命名路径', description: '在工作区内移动或重命名文件。', parameters: objectSchema({ from: path, to: path }, ['from', 'to']) },
  { name: 'fs_write_text', label: '写入文件', description: '将文本写入工作区文件。', parameters: objectSchema({ path, text }, ['path', 'text']) },
  { name: 'novel_list_chapters', label: '列出章节', description: '列出小说正文的章节文件及字数。', parameters: objectSchema({}) },
  { name: 'novel_read_index', label: '读取索引', description: '读取小说人物状态和伏笔索引。', parameters: objectSchema({}) },
  { name: 'novel_write_chapter', label: '写入章节', description: '将正文写入 stories/ 下的章节文件。', parameters: objectSchema({ path, text }, ['path', 'text']) },
  { name: 'screenplay_list_scenes', label: '列出场次', description: '按作品顺序列出剧本场次。', parameters: objectSchema({}) },
  { name: 'memory_search', label: '检索记忆', description: '检索本作品的长期记忆。', parameters: objectSchema({ query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, ['query']) },
  { name: 'memory_upsert', label: '保存记忆', description: '保存或更新本作品的长期记忆。', parameters: objectSchema({ key: { type: 'string' }, value: { type: 'string' } }, ['key', 'value']) },
]

function toolResultText(value: JsonValue): string {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch { return String(value) }
}

function toolsFor(workspaceRoot: string | undefined, allowedNames: string[]): AgentTool[] {
  if (!workspaceRoot) return []
  const allowed = new Set(allowedNames)
  return TOOL_DEFINITIONS.filter((definition) => allowed.has(definition.name)).map((definition) => ({
    name: definition.name,
    label: definition.label,
    description: definition.description,
    parameters: definition.parameters,
    execute: async (_toolCallId: string, params: unknown, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, JsonValue>
      const value = await agentToolCall({ workspaceRoot, name: definition.name, args, signal })
      return { content: [{ type: 'text' as const, text: toolResultText(value) }], details: value, structuredContent: value }
    },
  }))
}

function resultValue(result: unknown, isError: boolean): JsonValue | undefined {
  if (!result || typeof result !== 'object') return undefined
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const message = content?.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n')
  if (isError && message) return { error: message }
  const details = (result as { details?: unknown }).details
  if (details !== undefined) return details as JsonValue
  return message ? { error: message } : undefined
}

export function runPiAgent(args: {
  userText: string
  history?: PiHistoryMessage[]
  systemPrompt?: string
  workspaceRoot?: string
  kind?: AgentKind
  providerId?: string | null
  assistantId?: string | null
  completion?: boolean
  timeoutMs?: number
  onText?: (fullText: string) => void
  onTool?: (event: PiToolEvent) => void
}): PiRun {
  let agent: Agent | undefined
  const controller = new AbortController()
  let output = ''
  let step = 0
  let requests = 0
  let continuation = false
  const pendingTools = new Map<string, PiToolEvent>()

  const work = (async () => {
    const config = await agentRuntimeConfig({
      workspaceRoot: args.workspaceRoot,
      providerId: args.providerId,
      assistantId: args.assistantId,
      completion: args.completion ?? false,
    }, controller.signal)
    controller.signal.throwIfAborted()
    const provider = config.provider
    const model = modelFor(provider)
    const history = (args.history ?? []).map((message) => textMessage(message.role, message.content, provider))
    const tools = toolsFor(args.workspaceRoot, config.tools)
    const contextPrompt = [config.systemPrompt, args.systemPrompt?.trim()]
      .filter((part): part is string => !!part)
      .join('\n\n')
    agent = new Agent({
      streamFn: streamFor(provider, config),
      toolExecution: 'sequential',
      prepareRequest: () => {
        if (++requests > 32) throw new Error('已达到本轮生成上限，请检查工具结果后继续。')
      },
      finishTurn: ({ message }) => {
        if (message.stopReason === 'length') {
          continuation = true
          agent?.steer({ role: 'user', content: '从刚才中断处继续，保持格式，不重复已输出的文字。', timestamp: Date.now() })
        }
      },
      initialState: {
        model,
        systemPrompt: contextPrompt,
        tools,
        messages: history,
      },
    })
    const unsubscribe = agent.subscribe((event) => {
      if (controller.signal.aborted) return
      if (event.type === 'message_start' && event.message.role === 'assistant' && output && !continuation) {
        output += '\n\n'
      }
      if (event.type === 'message_start' && event.message.role === 'assistant') continuation = false
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        output += event.assistantMessageEvent.delta
        args.onText?.(output)
      } else if (event.type === 'tool_execution_start') {
        step += 1
        const tool: PiToolEvent = {
          actionId: event.toolCallId,
          step,
          tool: event.toolName,
          phase: 'start',
          args: event.args as Record<string, JsonValue>,
        }
        pendingTools.set(event.toolCallId, tool)
        args.onTool?.(tool)
      } else if (event.type === 'tool_execution_end') {
        const previous = pendingTools.get(event.toolCallId)
        args.onTool?.({
          actionId: event.toolCallId,
          step: previous?.step ?? step,
          tool: event.toolName,
          phase: 'finish',
          args: previous?.args ?? {},
          result: resultValue(event.result, event.isError),
          ok: !event.isError,
          durationMs: event.durationMs,
        })
        pendingTools.delete(event.toolCallId)
      }
    })
    try {
      await agent.prompt(args.userText)
      controller.signal.throwIfAborted()
      if (agent.state.errorMessage) throw new Error(agent.state.errorMessage)
      if (!output.trim()) throw new Error('未收到任何回复，请检查 Provider / API Key')
      return output
    } catch (error) {
      controller.signal.throwIfAborted()
      const message = agent.state.errorMessage
      throw new Error(message || (error instanceof Error ? error.message : String(error)))
    } finally {
      unsubscribe()
    }
  })()

  let timer: ReturnType<typeof setTimeout>
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => {
      agent?.abort()
      reject(controller.signal.reason)
    }, { once: true })
    timer = setTimeout(() => controller.abort(new Error('生成超时，未收到完整结果。')), args.timeoutMs ?? 330000)
  })
  const promise = Promise.race([work, aborted]).finally(() => clearTimeout(timer))

  return {
    promise,
    cancel: () => controller.abort(new DOMException('生成已停止', 'AbortError')),
  }
}

/** Pi-backed completion without workspace tools, used by Studio and planning. */
export function runPiCompletion(args: {
  system: string
  user: string
  providerId?: string | null
  assistantId?: string | null
  onText?: (fullText: string) => void
}): PiRun {
  return runPiAgent({
    userText: args.user,
    systemPrompt: args.system,
    providerId: args.providerId,
    assistantId: args.assistantId,
    completion: true,
    onText: args.onText,
  })
}
