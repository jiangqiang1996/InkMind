/**
 * 脚本化 mock 模型引擎（测试用「mock 车道」的唯一实现）：OpenAI 兼容的 /v1 端点 + SSE 流式，
 * 回复由脚本回调按请求内容决定——纯文本、工具调用、慢速流三种形态都支持。
 *
 * 为什么抽成公共 helper：e2e 的 mock 引擎此前手写在单个 spec 里（列表窗全局助手），
 * 任何新用例想用 mock 模型都得复制一份 SSE 拼帧逻辑；抽到这里之后「mock 车道」与
 * provider 车道同属一个模型接缝（见 tests/helpers/model-preflight.ts），
 * 换车道只改一个环境变量，不必改用例。
 *
 * 与真实上游的形态对齐点（保持与产品链路同构，mock 才有验真价值）：
 * - tool_calls 的参数按 16 字符分片流式下发（真实供应商普遍分片，dsh 侧按分片拼装）；
 * - 文本按 8 字符分片；`【慢速】` 标记逐片延时，制造可持续观察的流式窗口；
 * - finish_reason 分别为 `tool_calls` / `stop`，随后 `data: [DONE]`。
 */
import http from 'node:http'

/** 脚本可读的请求视图：已把「本轮用户输入 / 工具是否已回执 / 工具结果」算好，脚本不必重复解析 */
export interface MockModelRequest {
  /** 上游原始消息数组（assistant 帧含 tool_calls、tool 帧含 tool_call_id） */
  messages: Array<{ role: string; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown }>
  /** 本轮用户输入：尾部连续 user 帧拼接（dsh 会在末尾追加 system-reminder 型 user 帧） */
  lastUserText: string
  /** 本轮是否已有工具回执（仅统计最后一条 user 之后的 tool 帧，跨轮历史帧不算） */
  hasToolResult: boolean
  /** 请求的模型 id */
  model: string
  /** 本轮提供给模型的工具名（OpenAI tools[].function.name）：用例据此断言工具可见性门控 */
  toolNames: string[]
}

/** 脚本回复：二选一（都给时优先 toolCall） */
export interface ScriptedReply {
  toolCall?: { name: string; args: Record<string, unknown> }
  text?: string
}

/** 脚本回调：返回 null 表示按默认文本回复（`这是 mock 模型的默认回复。`） */
export type MockModelScript = (request: MockModelRequest) => ScriptedReply | null

export interface ScriptedModelServer {
  /** OpenAI 兼容 baseUrl（`http://127.0.0.1:<port>/v1`），直接写进 models.json 的 baseUrl */
  url: string
  port: number
  /** 已收到的请求（按到达序）：用例据此断言「模型真的看到了这一轮」 */
  requests: MockModelRequest[]
  close(): Promise<void>
}

/** 消息内容归一为文本（string 或 content parts 数组两种形态） */
export function mockContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : ''))
      .join('\n')
  }
  return ''
}

/** 工具名 → 结果文本（按 assistant 帧里的 tool_calls id 反查；多步链路脚本按名字取上一步回执） */
export function mockToolResults(messages: MockModelRequest['messages']): Array<{ name: string; content: string }> {
  const names = new Map<string, string>()
  const out: Array<{ name: string; content: string }> = []
  for (const message of messages as Array<Record<string, unknown>>) {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls as Array<{ id?: unknown; function?: { name?: unknown } }>) {
        if (typeof call.id === 'string') names.set(call.id, String(call.function?.name ?? ''))
      }
    }
    if (message.role === 'tool') {
      out.push({ name: names.get(String(message.tool_call_id ?? '')) ?? '', content: mockContentText(message.content) })
    }
  }
  return out
}

/** 工具回执里的 JSON（工具一律回 JSON 串；解析失败返回 null 让脚本停在当前步） */
export function mockToolResultJson(content: string): Record<string, unknown> | null {
  const start = content.indexOf('{')
  const end = content.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * 从「用户指令」里取绝对路径清单（脚本侧共用的唯一取法）：
 * - 只取指令段：官方斜杠技能手势会把技能正文以 `<skill_content>` 追加在同一帧里，
 *   技能正文自带的示例路径不是用户给的来源（曾把技能目录当来源一起提交，被授权闸门整批拒绝）；
 * - 多源按「、」拆回逐项路径（弹窗的等价指令就是这么拼的）；
 * - 丢掉 `.inkmind` 内部路径（应用自身目录永不是导入来源）。
 */
export function mockInstructionPaths(lastUserText: string): string[] {
  const instruction = lastUserText.split('<skill_content')[0] ?? lastUserText
  return (instruction.match(/(?:[A-Za-z]:[\\/]|(?<![^\s：、])\/(?=[^/\s]+\/))[^\s，。；;]*/g) ?? [])
    .flatMap(candidate => candidate.split('、'))
    .map(candidate => candidate.trim().replace(/[）)】\]]$/, ''))
    .filter(candidate => candidate.length > 3 && !candidate.includes('.inkmind'))
}

function sseChunk(base: Record<string, unknown>, delta: Record<string, unknown>, finishReason: string | null): string {
  return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
}

export interface ScriptedModelServerOptions {
  /** 目录与请求里用的模型 id（缺省 `test`；与 models.json 的 models[].id 同值） */
  modelId?: string
  /** 默认文本回复（脚本返回 null 时用） */
  defaultText?: string
  /** `【慢速】` 标记下每片的延时（毫秒；缺省 300） */
  slowChunkDelayMs?: number
  /** 文本分片长度（缺省 8）与工具参数分片长度（缺省 16） */
  textChunkSize?: number
  toolArgsChunkSize?: number
}

/**
 * 起一个脚本化 mock 模型服务器（监听 127.0.0.1 随机端口）。
 * 只实现测试需要的两个端点：GET /v1/models（目录）与 POST /v1/chat/completions（对话，流式）。
 */
export async function createScriptedModelServer(
  script: MockModelScript,
  options: ScriptedModelServerOptions = {},
): Promise<ScriptedModelServer> {
  const modelId = options.modelId ?? 'test'
  const defaultText = options.defaultText ?? '这是 mock 模型的默认回复。'
  const slowDelay = options.slowChunkDelayMs ?? 300
  const textChunk = options.textChunkSize ?? 8
  const toolChunk = options.toolArgsChunkSize ?? 16
  const requests: MockModelRequest[] = []

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => { chunks.push(chunk as Buffer) })
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf-8')
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: modelId, object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        let parsed: { messages?: MockModelRequest['messages']; model?: string; tools?: unknown } = {}
        try { parsed = JSON.parse(body) as typeof parsed } catch { /* 默认文本回复 */ }
        const messages = parsed.messages ?? []
        const toolNames = Array.isArray(parsed.tools)
          ? parsed.tools.flatMap(item => {
            if (!item || typeof item !== 'object') return []
            const fn = (item as { function?: unknown }).function
            const name = fn && typeof fn === 'object' ? (fn as { name?: unknown }).name : undefined
            return typeof name === 'string' && name ? [name] : []
          })
          : []
        // 仅本轮（最后一条 user 消息之后）的 tool 帧才算「工具已回执」：跨轮历史 tool 帧不得吞掉新一轮标签
        const lastUserIndex = messages.map(m => m.role).lastIndexOf('user')
        const hasToolResult = messages.some((message, index) => index > lastUserIndex && message.role === 'tool')
        // 本轮用户输入 = 尾部连续 user 帧拼接（历史轮用户消息被 assistant/tool 帧隔开，不会混入）
        let lastUserText = ''
        for (let index = messages.length - 1; index >= 0 && messages[index]!.role === 'user'; index -= 1) {
          lastUserText = `${mockContentText(messages[index]!.content)}\n${lastUserText}`
        }
        const request: MockModelRequest = { messages, lastUserText, hasToolResult, model: parsed.model ?? modelId, toolNames }
        requests.push(request)
        const reply = script(request) ?? {}
        const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: modelId }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(sseChunk(base, { role: 'assistant', content: '' }, null))
        if (reply.toolCall) {
          const callId = `call_${Date.now()}`
          res.write(sseChunk(base, { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: reply.toolCall.name, arguments: '' } }] }, null))
          const argsJson = JSON.stringify(reply.toolCall.args)
          for (let i = 0; i < argsJson.length; i += toolChunk) {
            res.write(sseChunk(base, { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(i, i + toolChunk) } }] }, null))
          }
          res.write(sseChunk(base, {}, 'tool_calls'))
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        const text = reply.text ?? defaultText
        // 【慢速】标记：逐块延时，制造可持续观察的流式窗口（运行中发送追问的前提）
        const slow = lastUserText.includes('【慢速】')
        const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
        void (async () => {
          for (let i = 0; i < text.length; i += textChunk) {
            if (slow) await sleep(slowDelay)
            res.write(sseChunk(base, { content: text.slice(i, i + textChunk) }, null))
          }
          res.write(sseChunk(base, {}, 'stop'))
          res.write('data: [DONE]\n\n')
          res.end()
        })()
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
    })
  })

  const { promise, resolve, reject } = Promise.withResolvers<number>()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  const port = await promise
  return {
    url: `http://127.0.0.1:${port}/v1`,
    port,
    requests,
    close: () => new Promise<void>(done => { server.close(() => done()) }),
  }
}