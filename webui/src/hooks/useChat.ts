import { useCallback, useEffect, useRef, useState } from 'react'
import { runPiAgent, type PiRun, type PiToolEvent } from '../api/piAgent'

/** 常见后端错误 → 中文用户话术；未命中时原样透传 */
const ERROR_I18N: Array<[RegExp, string]> = [
  [/no api key|api key not found|no providers configured/i, '未配置 API Key 或 Provider——点击右上角「设置」添加配置'],
  [/api key.*(invalid|incorrect|unauthorized)|401/i, 'API Key 无效或已过期——请到「设置」检查密钥'],
  [/workspace not set/i, '尚未打开作品目录'],
  [/insufficient (quota|balance)|quota exceeded|billing/i, 'Provider 额度或余额不足'],
  [/rate limit|429/i, '请求过于频繁（触发限速），稍后重试'],
  [/timed? out|timeout/i, '连接超时——检查网络或 Provider 地址'],
  [/request failed|network|failed to fetch|provider request failed/i, '网络请求失败——检查网络连接或 Provider 地址'],
  [/http 4\d\d/i, '请求被拒绝（4xx）——检查模型名 / 参数 / 密钥'],
  [/http 5\d\d/i, 'Provider 服务端错误（5xx），稍后重试'],
  [/missing choices/i, 'Provider 返回格式异常——确认 base_url 指向 OpenAI 兼容接口'],
  [/decode failed|stream parse failed/i, '响应解析失败——Provider 可能不支持流式返回'],
]

/** 错误中文化：命中映射输出中文话术并附原文摘录，未命中原样透传 */
export function localizeError(raw: string): string {
  for (const [re, msg] of ERROR_I18N) {
    if (re.test(raw)) return `${msg}（${raw.slice(0, 120)}）`
  }
  return raw
}

export type ChatRole = 'user' | 'assistant'

/** 一次工具调用步骤（Cline 式步骤卡数据） */
export type AgentStep = {
  actionId: string
  step: number
  tool: string
  phase: string
  ok?: boolean
  durationMs?: number
  inputPreview?: string
  observationPreview?: string
  /** fs_list_dir 的紧凑列表 */
  listItems?: Array<{ name: string; kind: string }>
  readPath?: string
  readLines?: number
  readChars?: number
  readPreview?: string
  writePath?: string
}

export type ChatItem = {
  id: string
  role: ChatRole
  content: string
  streaming?: boolean
  streamId?: string
  failed?: string
  stopped?: boolean
  /** 本条 assistant 消息期间的工具步骤 */
  steps?: AgentStep[]
}

export type ChatMessagePayload = {
  role: 'user' | 'assistant' | 'system'
  content: string
  [k: string]: unknown
}

let seq = 0
const newId = () => `m-${Date.now()}-${(seq += 1)}`

type ChatRun = { id: string; output: string; pi: PiRun; timer?: number }

function compact(value: unknown, max = 220): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
  return raw.length > max ? `${raw.slice(0, max)}…` : raw
}

function mapToolEvent(event: PiToolEvent): AgentStep {
  const result = event.result
  const step: AgentStep = {
    actionId: event.actionId,
    step: event.step,
    tool: event.tool,
    phase: event.phase,
    ok: event.ok,
    durationMs: event.durationMs,
    inputPreview: compact(event.args, 180),
    observationPreview: result === undefined ? undefined : compact(result, 220),
  }
  if (event.tool === 'fs_list_dir' && result && typeof result === 'object' && !Array.isArray(result)) {
    const items = (result as { items?: unknown }).items
    if (Array.isArray(items)) {
      step.listItems = items.slice(0, 28).filter((item): item is { name: string; kind: string } => (
        !!item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'
      )).map((item) => ({ name: item.name, kind: item.kind === 'dir' ? 'dir' : 'file' }))
    }
  }
  if (event.tool === 'fs_read_text') {
    const path = event.args.path
    if (typeof path === 'string') step.readPath = path
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const readText = (result as { text?: unknown }).text
      if (typeof readText === 'string') {
        step.readLines = readText ? readText.split(/\r?\n/).length : 0
        step.readChars = readText.length
        step.readPreview = readText.length > 420 ? `${readText.slice(0, 420)}\n…` : readText
      }
    }
  }
  if (event.tool === 'fs_write_text' || event.tool === 'novel_write_chapter') {
    const path = event.args.path
    if (typeof path === 'string') step.writePath = path
  }
  return step
}

function updateStep(steps: AgentStep[], incoming: AgentStep): AgentStep[] {
  const existing = steps.findIndex((step) => step.actionId === incoming.actionId)
  if (existing < 0) return [...steps, incoming]
  const previous = steps[existing]
  const next = [...steps]
  next[existing] = {
    ...previous,
    ...incoming,
    inputPreview: incoming.inputPreview || previous.inputPreview,
    readPath: incoming.readPath || previous.readPath,
    writePath: incoming.writePath || previous.writePath,
  }
  return next
}

export function useChat(workspaceRoot?: string, kind: 'novel' | 'screenplay' = 'novel') {
  const [messages, setMessages] = useState<ChatItem[]>([])
  const [busy, setBusy] = useState(false)
  const activeRun = useRef<ChatRun | null>(null)
  /** 最新消息列表镜像（供 resendFrom 读取，避免闭包过期） */
  const messagesRef = useRef<ChatItem[]>([])
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  const finishStream = useCallback((run: ChatRun, patch: Partial<ChatItem>) => {
    if (activeRun.current !== run) return false
    activeRun.current = null
    window.clearTimeout(run.timer)
    setBusy(false)
    setMessages((items) => items.map((item) => (
      item.streamId === run.id ? { ...item, streaming: false, ...patch } : item
    )))
    return true
  }, [])

  const startStream = useCallback((userText: string, history: ChatMessagePayload[], opts?: {
    systemPrompt?: string
    providerId?: string | null
    assistantId?: string | null
  }) => {
    if (activeRun.current) return
    const streamId = `pi-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    let run!: ChatRun
    const pi = runPiAgent({
      userText,
      history: history.filter((message): message is ChatMessagePayload & { role: 'user' | 'assistant' } => message.role !== 'system')
        .map((message) => ({ role: message.role, content: message.content })),
      systemPrompt: opts?.systemPrompt,
      workspaceRoot,
      kind,
      providerId: opts?.providerId,
      assistantId: opts?.assistantId,
      onText: (fullText) => {
        if (activeRun.current !== run) return
        run.output = fullText
        setMessages((items) => items.map((item) => item.streamId === streamId ? { ...item, content: fullText } : item))
      },
      onTool: (event) => {
        if (activeRun.current !== run) return
        const incoming = mapToolEvent(event)
        setMessages((items) => items.map((item) => item.streamId === streamId
          ? { ...item, steps: updateStep(item.steps ?? [], incoming) }
          : item))
      },
    })
    run = { id: streamId, output: '', pi }
    activeRun.current = run
    setBusy(true)
    setMessages((items) => [
      ...items,
      { id: newId(), role: 'user', content: userText },
      { id: newId(), role: 'assistant', content: '', streaming: true, streamId, steps: [] },
    ])
    run.timer = window.setTimeout(() => {
      if (finishStream(run, { failed: '等待完整回复超时，请重试。' })) pi.cancel()
    }, 260000)
    void pi.promise.then((output) => {
      finishStream(run, { content: output, failed: output.trim() ? undefined : '未收到任何回复，请检查 Provider / API Key 配置' })
    }).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'AbortError') {
        finishStream(run, { stopped: true, content: run.output })
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      finishStream(run, { failed: localizeError(message) })
    })
  }, [finishStream, kind, workspaceRoot])

  const send = useCallback(
    async (userText: string, opts?: { assistantId?: string | null; providerId?: string | null; systemPrompt?: string; useMarkdown?: boolean }) => {
      const text = userText.trim()
      if (!text || activeRun.current) return
      const history: ChatMessagePayload[] = messagesRef.current.map((item) => ({ role: item.role, content: item.content }))
      startStream(text, history, opts)
    },
    [startStream],
  )

  const cancel = useCallback(() => {
    const run = activeRun.current
    if (run && finishStream(run, { stopped: true, content: run.output })) run.pi.cancel()
  }, [finishStream])

  const clear = useCallback(() => {
    cancel()
    setMessages([])
  }, [cancel])

  const restore = useCallback((msgs: Array<{ role: ChatRole; content: string }>) => {
    cancel()
    setMessages(msgs.map((message) => ({
      id: newId(),
      role: message.role,
      content: String(message.content ?? ''),
    })))
  }, [cancel])

  /** 以最后一条用户消息重发（重新生成）：丢弃其后的全部消息 */
  const resendFrom = useCallback((userText: string, opts?: { systemPrompt?: string }) => {
    cancel()
    const current = messagesRef.current
    const index = current.map((item) => item.role).lastIndexOf('user')
    const history = (index >= 0 ? current.slice(0, index) : [])
      .map((item) => ({ role: item.role, content: item.content } as ChatMessagePayload))
    setMessages(history.map((message) => ({
      id: newId(),
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.content,
    })))
    startStream(userText, history, opts)
  }, [cancel, startStream])

  useEffect(() => () => {
    const run = activeRun.current
    if (run) {
      activeRun.current = null
      window.clearTimeout(run.timer)
      run.pi.cancel()
    }
  }, [])

  return { messages, busy, send, cancel, clear, restore, resendFrom }
}
