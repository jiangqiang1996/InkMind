/**
 * 会话历史压缩集成测试：真实 dsh 插件栈 + 本地 OpenAI-compatible SSE mock。
 *
 * 契约：
 * - 大窗口模型 contextWindow=32768，阈值取 C().dsh.compaction.thresholdRatio（出厂 80%）。
 * - 同一 persistentId 逐轮 createDshSession → session.prompt → dispose，验证 JSONL resume 后的压力测量。
 * - 阈值前只出现普通模型请求；达到阈值后，官方 compaction engine 自动发起一次摘要请求。
 * - 摘要请求紧邻的下一条普通请求必须含 <compacted-summary> 与摘要标记，早期回复标记消失、近期回复保留。
 * - 全程只调用 session.prompt；每个会话的 runCommand 均保持零调用。
 * - 切模闭环（第二个用例）：大窗口模型积累历史后切到小窗口模型（12288），dsh 0.3 在切模
 *   pre-step 按切换后的路由做压力压缩（摘要目标取 settings.yaml 指定的大窗口模型）→
 *   普通请求落回小窗口并携带 <compacted-summary> 成功继续；宿主侧同时收到一条 compaction
 *   检查点事件（渲染层卡片数据源）。
 *
 * 模型请求只发往 127.0.0.1 上的本地 OpenAI-compatible SSE mock，不访问公网。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { INKMIND_DIR } from '../../src/shared/protocol.js'
import { C } from '../../src/shared/app-config.js'
import { queryUsage } from '../../src/main/usage/usage-ledger.js'
import { saveAuthMap } from '../../src/main/fs/local-credentials.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'
import { SafeStorageHelper } from '../../src/main/safe-storage.js'
import { rmWithRetry } from '../helpers/cleanup'

const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => fakeUserData.path) },
  // 凭据 fail-closed：明文前缀通道已下线，测试须走真实加密落盘路径。
  // node 环境无 DPAPI，safeStorage 以 base64 往返桩实现（与授权域测试同口径）。
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((text: string) => Buffer.from(`enc:${text}`, 'utf8')),
    decryptString: vi.fn((buffer: Buffer) => {
      const raw = buffer.toString('utf8')
      if (!raw.startsWith('enc:')) throw new Error('密文格式无效')
      return raw.slice(4)
    }),
  },
}))

const PROVIDER_ID = 'compaction-mock'
const MODEL_ID = 'compaction-model'
const MODEL_REF = `${PROVIDER_ID}:${MODEL_ID}`
/** 低上下文模型（切模用例）：窗口 12288，远小于上面的 32768 大窗口。
 *  dsh 0.3 在切模 pre-step 以「窗口 - 输出预留 - headroom」与 80% 两者取小作为压力阈值（~9216），
 *  该窗口让切模前历史（~14k）超过压力阈值触发主动压缩，但压缩后（~8k）可安全落入窗口内。 */
const SMALL_MODEL_ID = 'compaction-small-model'
const SMALL_MODEL_REF = `${PROVIDER_ID}:${SMALL_MODEL_ID}`
const SMALL_CONTEXT_WINDOW = 12288
/** 切模回归模型：发现元数据 max_output_tokens === context_window（OpenCode Go 免费档实际形态） */
const MAX_EQ_CONTEXT_MODEL_A = 'compaction-max-eq-a'
const MAX_EQ_CONTEXT_MODEL_B = 'compaction-max-eq-b'
const MAX_EQ_CONTEXT_MODEL_REF_A = `${PROVIDER_ID}:${MAX_EQ_CONTEXT_MODEL_A}`
const MAX_EQ_CONTEXT_MODEL_REF_B = `${PROVIDER_ID}:${MAX_EQ_CONTEXT_MODEL_B}`
const MAX_EQ_CONTEXT_WINDOW = 65536
/** 切模用例的独立持久会话（不与自动压缩用例共享历史） */
const SWITCH_PERSISTENT_ID = 'inkmind:compaction-switch:stable-session'
// 窗口余量按dsh 0.2 的压缩重放口径留足：压缩请求要重放整段会话前缀加压缩指令
// （prefix + 指令 ≈ prefix + 200 tokens），窗口若只比阈值大一点点，压缩自身就会溢出。
// 32768 × 0.8 = 26214 阈值；填充五轮落在 ~28k（≥阈值且 <窗口），压缩重放与随后的
// 普通请求都装得下，压缩在派发前按压力触发。
const CONTEXT_WINDOW = 32768
const PERSISTENT_ID = 'inkmind:compaction-auto:stable-session'
const COMPACTION_ENGINE_MARKER = 'You are performing a CONTEXT CHECKPOINT COMPACTION.'
const COMPACTED_SUMMARY_OPEN = '<compacted-summary>'
const EARLY_FILL_MARKER = 'EARLY_FILL_SHOULD_BE_REMOVED'
const RECENT_FILL_MARKER = 'RECENT_FILL_SHOULD_REMAIN'
const SUMMARY_MARKER = 'EARLY_CHECKPOINT_SUMMARY_MARKER'
const TRIGGER_MARKER = 'TRIGGERED_AFTER_AUTOMATIC_COMPACTION'
const FILL_UNIT = '上下文填充内容。'

interface WireMessage {
  role: string
  content?: unknown
}

type RequestKind = 'fill' | 'compaction' | 'trigger'

interface CapturedRequest {
  index: number
  kind: RequestKind
  model: string
  messages: WireMessage[]
  fullText: string
  bodyChars: number
  approxPromptTokens: number
}

interface StreamUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

interface FillRound {
  label: string
  prompt: string
  replyMarker: string
  repeats: number
}

const FILL_ROUNDS: FillRound[] = [
  { label: '早期小填充', prompt: '自动压缩填充回合：早期历史', replyMarker: EARLY_FILL_MARKER, repeats: 1500 },
  { label: '近期小填充', prompt: '自动压缩填充回合：近期历史预备', replyMarker: RECENT_FILL_MARKER, repeats: 1500 },
  { label: '近期大填充一', prompt: '自动压缩填充回合：近期历史一', replyMarker: RECENT_FILL_MARKER, repeats: 3500 },
  { label: '近期大填充二', prompt: '自动压缩填充回合：近期历史二', replyMarker: RECENT_FILL_MARKER, repeats: 3500 },
  { label: '近期大填充三', prompt: '自动压缩填充回合：近期历史三', replyMarker: RECENT_FILL_MARKER, repeats: 3600 },
]
const TRIGGER_PROMPT = '自动压缩填充回合：触发下一轮普通请求'

let root = ''
let agentDir = ''
let server: Server | undefined
let createDshSession: typeof import('../../src/main/agent/dsh-runtime.js')['createDshSession'] | undefined
let disposeRuntime: (() => Promise<void>) | undefined
const capturedRequests: CapturedRequest[] = []

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    if (!block || typeof block !== 'object') return ''
    const record = block as { type?: unknown; text?: unknown }
    return record.type === 'text' && typeof record.text === 'string' ? record.text : ''
  }).join('')
}

function messagesText(messages: WireMessage[]): string {
  return messages.map(message => `${message.role}:${contentText(message.content)}`).join('\n')
}

/** 从完整历史中提取本轮控制文本：dsh 会在用户输入后追加 runtime-context user 快照，
 *  resume 后同一请求又会携带此前全部轮次；直接 substring 整个 messages 会误命中旧轮提示。 */
function currentControlText(messages: WireMessage[]): string {
  const userTexts = messages
    .filter(message => message.role === 'user')
    .map(message => contentText(message.content))
  const compaction = userTexts.findLast(text => text.includes(COMPACTION_ENGINE_MARKER))
  if (compaction) return compaction
  const trigger = userTexts.findLast(text => text.includes(TRIGGER_PROMPT))
  if (trigger) return trigger
  for (let index = userTexts.length - 1; index >= 0; index--) {
    const text = userTexts[index]!
    if (FILL_ROUNDS.some(round => text.includes(round.prompt))) return text
  }
  return userTexts.at(-1) ?? ''
}

function preview(text: string, maxChars = 180): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars)}…` : oneLine
}

function fillReply(marker: string, repeats: number): string {
  return `${marker}\n${FILL_UNIT.repeat(repeats)}`
}

function classifyRequest(controlText: string): RequestKind {
  if (controlText.includes(COMPACTION_ENGINE_MARKER)) return 'compaction'
  if (controlText.includes(TRIGGER_PROMPT)) return 'trigger'
  return 'fill'
}

function replyForRequest(controlText: string, fullText = ''): string {
  if (controlText.includes(COMPACTION_ENGINE_MARKER)) return SUMMARY_MARKER
  // 溢出恢复的重试请求可能只携带检查点 + 模型切换通知（当前用户请求已被摘要捕获）：
  // 用「请求里出现 <compacted-summary>」识别为恢复重试，回触发标记证明重试真正发生
  if (fullText.includes(COMPACTED_SUMMARY_OPEN)) return TRIGGER_MARKER
  const round = FILL_ROUNDS.find(item => controlText.includes(item.prompt))
  if (round) return fillReply(round.replyMarker, round.repeats)
  if (controlText.includes(TRIGGER_PROMPT)) return TRIGGER_MARKER
  return `UNEXPECTED_REQUEST_REPLY:${preview(controlText, 80)}`
}

function requestLog(index: number): string {
  return capturedRequests.slice(index).map(request => [
    `#${request.index}`,
    request.kind,
    `model=${request.model}`,
    `messages=${request.messages.length}`,
    `bodyChars=${request.bodyChars}`,
    `approxPromptTokens=${request.approxPromptTokens}`,
    `early=${request.fullText.includes(EARLY_FILL_MARKER)}`,
    `recent=${request.fullText.includes(RECENT_FILL_MARKER)}`,
    `summary=${request.fullText.includes(SUMMARY_MARKER)}`,
    `lastUser=${preview([...request.messages].reverse().find(message => message.role === 'user') ? contentText([...request.messages].reverse().find(message => message.role === 'user')?.content) : '')}`,
  ].join(' ')).join('\n')
}

function diagnostics(): string {
  const compaction = C().dsh.compaction
  const thresholdTokens = Math.floor(CONTEXT_WINDOW * compaction.thresholdRatio)
  const retentionValid = compaction.retainRatio !== null
    ? compaction.retainRatio < compaction.thresholdRatio
    : compaction.retainTokens < thresholdTokens
  return [
    `[compaction-auto] contextWindow=${CONTEXT_WINDOW}`,
    `thresholdRatio=${compaction.thresholdRatio} thresholdTokens=${thresholdTokens}`,
    `retainRatio=${String(compaction.retainRatio)} retainTokens=${compaction.retainTokens} retentionValid=${retentionValid}`,
    `normalRequests=${capturedRequests.filter(request => request.kind !== 'compaction').length}`,
    `compactionRequests=${capturedRequests.filter(request => request.kind === 'compaction').length}`,
    requestLog(0),
  ].join('\n')
}

function startMockServer(): Promise<Server> {
  const { promise, resolve, reject } = Promise.withResolvers<Server>()
  const instance = createServer((req, res) => {
    res.on('error', error => console.error('[compaction-auto][mock-response-error]', error))
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf-8')
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
        res.end(JSON.stringify({ data: [{ id: MODEL_ID, object: 'model' }] }))
        return
      }
      if (req.method !== 'POST' || !/chat\/completions$/.test(req.url ?? '')) {
        console.error('[compaction-auto][mock-unsupported]', req.method, req.url)
        res.writeHead(404, { 'content-type': 'application/json', connection: 'close' })
        res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
        return
      }

      let parsed: { messages?: WireMessage[]; model?: string; stream?: boolean }
      try {
        parsed = JSON.parse(body) as { messages?: WireMessage[]; model?: string; stream?: boolean }
      } catch (error) {
        console.error('[compaction-auto][mock-json-error]', error)
        res.writeHead(400, { 'content-type': 'application/json', connection: 'close' })
        res.end(JSON.stringify({ error: { message: 'mock: invalid JSON body' } }))
        return
      }

      const messages = Array.isArray(parsed.messages) ? parsed.messages : []
      const fullText = messagesText(messages)
      const controlText = currentControlText(messages)
      const kind = classifyRequest(controlText)
      const reply = replyForRequest(controlText, fullText)
      const promptTokens = Math.max(1, Math.ceil(body.length / 4) + 32)
      const completionTokens = Math.max(1, Math.ceil(reply.length / 4) + 8)
      const request: CapturedRequest = {
        index: capturedRequests.length + 1,
        kind,
        model: typeof parsed.model === 'string' ? parsed.model : '',
        messages,
        fullText,
        bodyChars: body.length,
        approxPromptTokens: promptTokens,
      }
      capturedRequests.push(request)
      console.log(
        `[compaction-auto][mock-request] #${request.index} kind=${kind} messages=${messages.length}`
        + ` bodyChars=${request.bodyChars} approxPromptTokens=${request.approxPromptTokens}`
        + ` promptTokens=${promptTokens} completionTokens=${completionTokens}`
        + ` control=${preview(controlText, 100)}`
        + ` early=${fullText.includes(EARLY_FILL_MARKER)} recent=${fullText.includes(RECENT_FILL_MARKER)}`
        + ` summary=${fullText.includes(SUMMARY_MARKER)} compacted=${fullText.includes(COMPACTED_SUMMARY_OPEN)}`,
      )

      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      }
      if (parsed.stream !== false) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'close',
        })
        const base = {
          id: `chatcmpl-${request.index}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: parsed.model ?? MODEL_ID,
        }
        const chunk = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) => {
          res.write(`data: ${JSON.stringify({ ...base, ...extra, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        chunk({ role: 'assistant', content: '' }, null)
        chunk({ content: reply }, null)
        chunk({}, 'stop', { usage })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }

      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify({
        id: `chatcmpl-${request.index}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: parsed.model ?? MODEL_ID,
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage,
      }))
    })
  })
  instance.once('error', reject)
  instance.listen(0, '127.0.0.1', () => resolve(instance))
  return promise
}

async function seedWorkspace(port: number): Promise<void> {
  agentDir = join(root, INKMIND_DIR)
  await mkdir(join(agentDir, C().paths.localDir), { recursive: true })
  // 工作空间根解析（摘要目标段经 getWorkspaceRoot 定位 settings.yaml）：userData 的 config.json 指向本次临时工作空间
  await writeFile(join(fakeUserData.path, 'config.json'), JSON.stringify({ workspaceRoot: root }), 'utf-8')
  await Promise.all([
    writeFile(join(agentDir, C().paths.modelsFile), JSON.stringify({
      providers: [{
        id: PROVIDER_ID,
        name: '本地压缩测试供应商',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        models: [{
          id: MODEL_ID,
          name: '本地压缩测试模型',
          contextWindow: CONTEXT_WINDOW,
          maxTokens: 2048,
        }, {
          id: SMALL_MODEL_ID,
          name: '本地小窗口模型',
          contextWindow: SMALL_CONTEXT_WINDOW,
          maxTokens: 1024,
        }, {
          id: MAX_EQ_CONTEXT_MODEL_A,
          name: '本地上限等于窗口模型 A',
          contextWindow: MAX_EQ_CONTEXT_WINDOW,
          maxTokens: MAX_EQ_CONTEXT_WINDOW,
        }, {
          id: MAX_EQ_CONTEXT_MODEL_B,
          name: '本地上限等于窗口模型 B',
          contextWindow: MAX_EQ_CONTEXT_WINDOW,
          maxTokens: MAX_EQ_CONTEXT_WINDOW,
        }],
      }],
    }, null, 2), 'utf-8'),
    writeFile(join(agentDir, C().paths.modelBindingsFile), JSON.stringify({
      defaultModelId: MODEL_REF,
      bindings: [],
    }, null, 2), 'utf-8'),
    // 空代理配置：base 与全部 persona 均留空，会话基线提示词不引入任何出厂人设（本用例只关心压缩口径）
    writeFile(join(agentDir, C().paths.agentPresetsFile), serializeAgentPresets({ base: '', agents: {} }), 'utf-8'),
    // 摘要目标固定为大窗口模型（官方 summarizationProvider/Model 对）：切到小窗口模型后，
    // 摘要请求本身若跟随小模型会再次溢出——这里同时验收宿主设置到引擎的接线
    writeFile(join(agentDir, C().paths.settingsFile), YAML.stringify({
      [C().compaction.settingsNamespace]: {
        summarizationProvider: PROVIDER_ID,
        summarizationModel: MODEL_ID,
      },
    }), 'utf-8'),
  ])
  // 凭据经真实加密通道落盘（明文前缀通道已下线，手写明文不再被识别）
  await saveAuthMap(agentDir, { [PROVIDER_ID]: SafeStorageHelper.encrypt('sk-local-compaction-test') })
}

async function closeServer(): Promise<void> {
  if (!server) return
  const current = server
  server = undefined
  await new Promise<void>((resolveClose, rejectClose) => {
    current.close(error => error ? rejectClose(error) : resolveClose())
    current.closeAllConnections()
  })
}

beforeAll(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-compaction-auto-userdata-'))
  root = await mkdtemp(join(tmpdir(), 'inkmind-compaction-auto-ws-'))
  server = await startMockServer()
  const address = server.address() as AddressInfo
  await seedWorkspace(address.port)

  console.log(
    `[compaction-auto][setup] root=${root} endpoint=http://127.0.0.1:${address.port}/v1`
    + ` contextWindow=${CONTEXT_WINDOW} thresholdRatio=${C().dsh.compaction.thresholdRatio}`
    + ` retainRatio=${String(C().dsh.compaction.retainRatio)} retainTokens=${C().dsh.compaction.retainTokens}`,
  )

  const runtimeModule = await import('../../src/main/agent/dsh-runtime.js')
  createDshSession = runtimeModule.createDshSession
  const runtime = await runtimeModule.getDshRuntime(agentDir)
  disposeRuntime = () => runtime.dispose()
  console.log('[compaction-auto][setup] 真实 dsh runtime 引导完成')
}, 120_000)

afterAll(async () => {
  await disposeRuntime?.().catch(error => console.error('[compaction-auto][runtime-dispose-error]', error))
  // dsh-runtime 的用量 appendUsage 异步落盘；通过同队列查询排空后再清理 userData。
  await queryUsage({ startMs: 0, endMs: Date.now() + 1000, groupBy: ['day'], scope: 'all' })
    .catch(error => console.error('[compaction-auto][usage-drain-error]', error))
  await closeServer().catch(error => console.error('[compaction-auto][server-close-error]', error))
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
  console.log('[compaction-auto][teardown] 清理完成')
}, 120_000)

describe('真实 dsh 会话历史自动压缩', () => {
  it('阈值前无摘要请求；达到 80% 后自动摘要并用检查点替换早期历史', { timeout: 180_000 }, async () => {
    expect(createDshSession, '[compaction-auto] createDshSession 未装配').toBeTypeOf('function')
    expect(C().dsh.compaction.auto, '[compaction-auto] 自动压缩开关必须启用').toBe(true)
    expect(C().dsh.compaction.thresholdRatio, '[compaction-auto] 本用例按出厂 80% 阈值验收').toBe(0.8)

    const runPromptRound = async (label: string, prompt: string, expectedReply: string): Promise<StreamUsage | undefined> => {
      if (!createDshSession) throw new Error('[compaction-auto] createDshSession 未装配')
      const before = capturedRequests.length
      const session = await createDshSession({
        agentDir,
        cwd: root,
        persistentId: PERSISTENT_ID,
        toolsHidden: true,
        feature: 'chat',
      })
      const commandSpy = vi.spyOn(session, 'runCommand')
      let latestUsage: StreamUsage | undefined
      const unsubscribe = session.subscribe(event => {
        if (event.type === 'context_usage' && event.usage) latestUsage = event.usage
      })
      try {
        const outcome = await session.prompt(prompt)
        expect(outcome.interrupted, `[compaction-auto] ${label} 回合被中断\n${diagnostics()}`).toBe(false)
        expect(outcome.text, `[compaction-auto] ${label} 最终普通回复错误\n${diagnostics()}`).toContain(expectedReply)
        expect(commandSpy, `[compaction-auto] ${label} 禁止调用 /compact`).not.toHaveBeenCalled()
        const newRequests = capturedRequests.slice(before)
        const usagePressure = latestUsage
          ? latestUsage.inputTokens
            + latestUsage.outputTokens
            + (latestUsage.cacheReadTokens ?? 0)
            + (latestUsage.cacheWriteTokens ?? 0)
          : undefined
        console.log(
          `[compaction-auto][round] ${label} newRequests=${newRequests.length}`
          + ` kinds=${newRequests.map(request => request.kind).join(',') || '(none)'}`
          + ` usagePressure=${String(usagePressure ?? '(none)')}`,
        )
        return latestUsage
      } finally {
        unsubscribe()
        await session.dispose()
      }
    }

    let finalFillUsage: StreamUsage | undefined
    for (const round of FILL_ROUNDS) {
      finalFillUsage = await runPromptRound(round.label, round.prompt, round.replyMarker)
      const summariesBeforeThreshold = capturedRequests.filter(request => request.kind === 'compaction')
      expect(
        summariesBeforeThreshold,
        `[compaction-auto] ${round.label} 完成后仍应处于阈值前，摘要请求数必须为 0\n${diagnostics()}`,
      ).toHaveLength(0)
    }

    const thresholdTokens = Math.floor(CONTEXT_WINDOW * C().dsh.compaction.thresholdRatio)
    const finalPressure = finalFillUsage
      ? finalFillUsage.inputTokens
        + finalFillUsage.outputTokens
        + (finalFillUsage.cacheReadTokens ?? 0)
        + (finalFillUsage.cacheWriteTokens ?? 0)
      : undefined
    expect(
      finalPressure,
      `[compaction-auto] 最后一轮填充应把提供方计量推过 ${thresholdTokens} token 阈值\n${diagnostics()}`,
    ).toBeTypeOf('number')
    expect(
      finalPressure!,
      `[compaction-auto] 最后一轮填充计量未达到 80% 阈值\n${diagnostics()}`,
    ).toBeGreaterThanOrEqual(thresholdTokens)
    expect(
      capturedRequests.some(request => request.kind === 'fill'
        && request.fullText.includes(EARLY_FILL_MARKER)
        && request.fullText.includes(RECENT_FILL_MARKER)),
      `[compaction-auto] 后续普通请求应从同一 persistentId resume 带回早期与近期历史\n${diagnostics()}`,
    ).toBe(true)

    await runPromptRound('阈值触发轮', TRIGGER_PROMPT, TRIGGER_MARKER)

    const compactionRequests = capturedRequests.filter(request => request.kind === 'compaction')
    expect(
      compactionRequests,
      `[compaction-auto] 达到阈值后应自动发出 compaction engine 请求`
      + `。contextWindow=${CONTEXT_WINDOW} thresholdTokens=${thresholdTokens}`
      + ` retainRatio=${String(C().dsh.compaction.retainRatio)} retainTokens=${C().dsh.compaction.retainTokens}。`
      + ` 当前 retainTokens 小于阈值才具备自动压缩配置有效性的必要条件。\n${diagnostics()}`,
    ).toHaveLength(1)

    const compactionRequest = compactionRequests[0]!
    expect(
      compactionRequest.fullText,
      `[compaction-auto] 摘要请求必须携带官方 compaction engine 指令\n${diagnostics()}`,
    ).toContain(COMPACTION_ENGINE_MARKER)

    const nextRequest = capturedRequests[compactionRequest.index]
    expect(
      nextRequest?.kind,
      `[compaction-auto] 摘要请求后的下一条请求必须是触发轮普通请求\n${diagnostics()}`,
    ).toBe('trigger')
    expect(
      nextRequest?.fullText,
      `[compaction-auto] 下一条普通请求必须包含 <compacted-summary> 和摘要标记\n${diagnostics()}`,
    ).toContain(COMPACTED_SUMMARY_OPEN)
    expect(
      nextRequest?.fullText,
      `[compaction-auto] 下一条普通请求必须包含模型生成的实际摘要标记\n${diagnostics()}`,
    ).toContain(SUMMARY_MARKER)
    expect(
      nextRequest?.fullText,
      `[compaction-auto] 早期填充回复应已被摘要检查点替换\n${diagnostics()}`,
    ).not.toContain(EARLY_FILL_MARKER)
    expect(
      nextRequest?.fullText,
      `[compaction-auto] 近期填充回复应逐字保留\n${diagnostics()}`,
    ).toContain(RECENT_FILL_MARKER)

    console.log(`[compaction-auto][success] 自动压缩闭环通过；各轮 session.runCommand 调用数均为 0\n${diagnostics()}`)
  })
})

describe('高上下文模型切换到低上下文模型', () => {
  /** 用大窗口模型逐轮积累历史（切模前的上下文） */
  const runLargeModelRound = async (round: FillRound): Promise<void> => {
    if (!createDshSession) throw new Error('[compaction-switch] createDshSession 未装配')
    const session = await createDshSession({
      agentDir,
      cwd: root,
      persistentId: SWITCH_PERSISTENT_ID,
      toolsHidden: true,
      feature: 'chat',
    })
    try {
      const outcome = await session.prompt(round.prompt)
      expect(outcome.interrupted, `[compaction-switch] ${round.label} 回合被中断\n${diagnostics()}`).toBe(false)
      expect(outcome.text, `[compaction-switch] ${round.label} 回复错误\n${diagnostics()}`).toContain(round.replyMarker)
    } finally {
      await session.dispose()
    }
  }

  it('切到小窗口模型后由官方切模压力压缩并继续（摘要走指定的大窗口模型）', { timeout: 180_000 }, async () => {
    expect(createDshSession, '[compaction-switch] createDshSession 未装配').toBeTypeOf('function')
    // 大窗口模型下积累四轮历史：累计约 14k token（超过小窗口 12288 与切模压力阈值 ~9216，
    // 低于大窗口 80% 阈值 26214），因此切模前不会触发自动压缩；切换到小窗口模型后
    // dsh 0.3 在 pre-step 用切换后的路由做模型切换压力压缩（摘要走配置的大窗口模型），再发普通请求
    for (const round of FILL_ROUNDS.slice(0, 4)) await runLargeModelRound(round)
    const pressureBeforeSwitch = capturedRequests.at(-1)?.approxPromptTokens ?? 0
    expect(
      pressureBeforeSwitch,
      `[compaction-switch] 切模前压力必须超过小窗口且低于大窗口阈值\n${diagnostics()}`,
    ).toBeGreaterThan(SMALL_CONTEXT_WINDOW)
    expect(
      pressureBeforeSwitch,
      `[compaction-switch] 切模前压力不得触发大窗口的自动压缩\n${diagnostics()}`,
    ).toBeLessThan(Math.floor(CONTEXT_WINDOW * C().dsh.compaction.thresholdRatio))

    const before = capturedRequests.length
    const compactionEvents: Array<{ compactionId: string; shadowedCount: number; shadowedTokens: number; provider: string; model: string }> = []
    const session = await createDshSession!({
      agentDir,
      cwd: root,
      persistentId: SWITCH_PERSISTENT_ID,
      toolsHidden: true,
      feature: 'chat',
      modelOverride: SMALL_MODEL_REF,
    })
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'compaction') compactionEvents.push(event)
    })
    try {
      const outcome = await session.prompt(TRIGGER_PROMPT)
      expect(outcome.interrupted, `[compaction-switch] 切模回合被中断\n${diagnostics()}`).toBe(false)
      expect(outcome.text, `[compaction-switch] 切模回合最终回复错误\n${diagnostics()}`).toContain(TRIGGER_MARKER)
    } finally {
      unsubscribe()
      await session.dispose()
    }

    const newRequests = capturedRequests.slice(before)
    // dsh 0.3：切模 pre-step 先做压力压缩（摘要请求走大窗口模型），随后才发小窗口普通请求
    expect(
      newRequests.map(request => request.kind),
      `[compaction-switch] 切模应先发一次摘要请求、再发切模后的普通请求\n${diagnostics()}`,
    ).toEqual(['compaction', 'trigger'])
    const compactionRequest = newRequests[0]!
    expect(
      compactionRequest.model,
      `[compaction-switch] 摘要请求必须走 settings.yaml 指定的大窗口模型（不跟随小模型）\n${diagnostics()}`,
    ).toBe(MODEL_ID)
    const afterCompaction = newRequests[1]!
    expect(
      afterCompaction.model,
      `[compaction-switch] 压缩后的普通请求必须路由到小窗口模型\n${diagnostics()}`,
    ).toBe(SMALL_MODEL_ID)
    expect(
      afterCompaction.fullText,
      `[compaction-switch] 压缩后的请求必须携带 <compacted-summary>\n${diagnostics()}`,
    ).toContain(COMPACTED_SUMMARY_OPEN)
    expect(
      afterCompaction.fullText,
      `[compaction-switch] 压缩后的请求必须包含实际摘要标记\n${diagnostics()}`,
    ).toContain(SUMMARY_MARKER)
    expect(
      afterCompaction.approxPromptTokens,
      `[compaction-switch] 压缩后的请求必须落回小窗口内\n${diagnostics()}`,
    ).toBeLessThan(SMALL_CONTEXT_WINDOW)
    expect(
      afterCompaction.fullText,
      `[compaction-switch] 切模前早期填充内容应已被摘要替换\n${diagnostics()}`,
    ).not.toContain(EARLY_FILL_MARKER)

    // 宿主侧压缩检查点事件：渲染层卡片的数据源，必须来自本次压缩且摘要模型为指定的大窗口模型
    expect(compactionEvents, `[compaction-switch] 应推送一条 compaction 检查点事件\n${diagnostics()}`).toHaveLength(1)
    expect(compactionEvents[0]).toMatchObject({ provider: PROVIDER_ID, model: MODEL_ID })
    expect(compactionEvents[0]!.shadowedCount).toBeGreaterThan(0)
    expect(compactionEvents[0]!.shadowedTokens).toBeGreaterThan(0)

    console.log('[compaction-switch][success] 切模压力压缩闭环通过')
  })
})

describe('模型发现 max_output_tokens 等于 context_window 时切换模型', () => {
  it('切到 B 后不再触发 MODEL_SWITCH_COMPACTION_FAILED，普通请求成功', { timeout: 120_000 }, async () => {
    const persistentId = 'inkmind:compaction-switch:max-eq-context'
    const first = await createDshSession!({
      agentDir,
      cwd: root,
      persistentId,
      toolsHidden: true,
      feature: 'chat',
      modelOverride: MAX_EQ_CONTEXT_MODEL_REF_A,
    })
    try {
      const outcome = await first.prompt(TRIGGER_PROMPT)
      expect(outcome.interrupted).toBe(false)
      expect(outcome.text).toContain(TRIGGER_MARKER)
    } finally {
      await first.dispose()
    }

    const before = capturedRequests.length
    const second = await createDshSession!({
      agentDir,
      cwd: root,
      persistentId,
      toolsHidden: true,
      feature: 'chat',
      modelOverride: MAX_EQ_CONTEXT_MODEL_REF_B,
    })
    try {
      const outcome = await second.prompt(TRIGGER_PROMPT)
      expect(outcome.interrupted, `[max-eq-switch] 切模回合被中断\n${diagnostics()}`).toBe(false)
      expect(outcome.text).toContain(TRIGGER_MARKER)
    } finally {
      await second.dispose()
    }
    const newRequests = capturedRequests.slice(before)
    expect(newRequests.map(request => request.kind)).toEqual(['trigger'])
    expect(newRequests[0]?.model).toBe(MAX_EQ_CONTEXT_MODEL_B)
  })
})
