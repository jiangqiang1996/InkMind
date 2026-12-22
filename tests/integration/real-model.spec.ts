/**
 * 真实模型集成测试：完整 dsh 运行时链路（需要网络与可服务的真实模型）。
 *
 * 模型来源（tests/helpers/model-preflight 单一真源）：环境变量注入的 OpenAI 兼容供应商
 * （INKMIND_TEST_LLM_BASE_URL / _API_KEY / _MODEL_ID，播种 models.json 供应商条目 + auth.json
 * 凭据 + `<供应商 id>:<模型>` 绑定）。未注入即整组跳过；通道不可用（不可达/限流/凭据失效）
 * 时同样整组跳过——常规 CI/单测运行不发起任何网络请求。
 *
 * 验证链路：
 *   模型目标解析 + 对话面探测 → 临时工作空间（model-bindings.json / models.json / auth.json）
 *   → createDshSession（dsh 插件树 + provider 路由）
 *   → 真实 HTTP 流式响应 → 事件流（text_delta/reasoning_delta）
 *   → 工具调用卡片载荷（read 工具经 dsh ToolRuntime 分发 + 权限 guard）
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import type { DshSessionEvent } from '../../src/main/agent/dsh-stream.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request as httpRequest } from 'node:http'
import { rmWithRetry } from '../helpers/cleanup'
// 真实模型目标（env 注入的 provider 车道）：单一真源 helper
import { identityCipher, probeRealModel, readEnvProviderProfile, resolveRealModelTarget, seedRealModelProvider, writeRealModelBindings } from '../helpers/model-preflight'
// 出厂绑定/代理配置真源（仓库 defaults/，集成测试允许直读）：全量文件夹具以其为基底覆盖被测条目
import { readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'
import { readFactoryAgentPresets } from '../../src/main/agent/agent-presets.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'

/** 真实模型目标（文件级解析；provider 未配置时为 null 并整组 skip） */
const target = await resolveRealModelTarget()
const configured = target !== null
// 逐用例预检：全量套件执行跨分钟级，通道可能中途限流/下线（文件级预检覆盖不到）
beforeEach(async (ctx) => {
  const probe = await probeRealModel()
  if (!probe.ready) ctx.skip(probe.reason)
}, 120_000)
const describeReal = configured ? describe : describe.skip

// app.getPath 指向 mkdtemp 临时目录（beforeAll 赋值）：不 mock electron 时 usage-ledger
// 取 app.getPath 恒抛 TypeError，用量台账静默不落盘（与 workflow-real.spec.ts:36-43 对齐）
// safeStorage 走 identity 密文桩：产品 SafeStorageHelper 对明文前缀 fail-closed，provider 车道
// 播种的凭据必须经真实加解密往返（encrypt→base64→decrypt），identity 桩保持同形。
const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => fakeUserData.path) },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf-8')),
  },
}))

// 工作空间根指向本文件 mkdtemp 临时目录：settings.yaml 读取（联网搜索/MCP 用户开关）经
// getWorkspaceRoot 定位，不 mock 时恒得 null → 「工作空间未初始化」。
// workspace-init 其余实现保持真实（与 workflow-real.spec.ts:45-49 对齐）
const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current || null) }
})

let root = ''
let agentDir = ''

// 顶层 await 读取出厂基线（vitest ESM）：任何夹具写入前完成
const factoryBindings = await readBundledToolBindings()
const factoryPresets = await readFactoryAgentPresets()

beforeAll(async () => {
  if (!configured) return
  root = await mkdtemp(join(tmpdir(), 'inkmind-real-'))
  mockRoot.current = root
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-real-ud-'))
  agentDir = join(root, '.inkmind')
  await Promise.all([
    mkdir(join(agentDir, 'agents'), { recursive: true }),
    // 技能目录：缺失时 listSkillFiles 告警并回落空列表，显式建空目录与真实工作空间一致
    mkdir(join(agentDir, 'skills'), { recursive: true }),
    mkdir(join(root, '正文'), { recursive: true }),
  ])
  // 绑定 + 供应商播种：provider 车道写 models.json 供应商条目与 local/auth.json 凭据
  // （identity 密文桩，与产品 SafeStorageHelper 同形往返）
  // 工作空间真源（新契约）：工具绑定/代理配置均为全量文件 = 出厂基线覆盖被测条目后整体写出；
  // 缺失的文件（如 skill-bindings.json、directory-mapping.json）回退出厂捆绑。
  await writeRealModelBindings(agentDir, target!, { agentIds: ['novel-writer'] })
  await seedRealModelProvider(agentDir, target!, identityCipher)
  // 以下写入相互独立（仅依赖上方 mkdir），并行收敛
  await Promise.all([
    // 全量工具绑定表：writer 收敛为「读 + 直写 + 章节事务四动词」（其余条目保持出厂基底）。
    // 工具面 = 绑定表 × 本次运行注册表求交，通用代理不出厂（走注册表全集豁免）
    writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({
      bindings: {
        ...factoryBindings,
        'novel-writer': ['read', 'write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort', 'count_words', 'get_writing_params'],
      },
    }), 'utf-8'),
    writeFile(join(root, '正文', '第一章.txt'), '剑客推开酒馆的门，风雪灌了进来。', 'utf-8'),
    // 全量代理配置文件 agent-presets.yml：覆盖 base，agents 沿用出厂人设
    // （官方组合条目 YAML 经 serializeAgentPresets 序列化，与产品写盘同源）
    writeFile(join(agentDir, 'agent-presets.yml'), serializeAgentPresets({
      base: '你是小说写作助手。',
      agents: factoryPresets.agents,
    }), 'utf-8'),
  ])
})

afterAll(async () => {
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

describeReal('真实模型：dsh 完整链路', () => {
  it('纯模型会话：真实流式响应并返回非空文本', { timeout: 120_000, retry: 2 }, async () => {
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const events: string[] = []
    const session = await createDshSession({ agentDir, cwd: root })
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'text_delta') events.push(event.delta)
    })
    try {
      const outcome = await session.prompt('用一句话续写：剑客推开酒馆的门之后，')
      const streamed = events.join('')
      expect(outcome.interrupted).toBe(false)
      // 流式事件或消息级兜底至少一条非空
      expect(streamed || outcome.text).toBeTruthy()
    } finally {
      unsubscribe()
      await session.dispose()
    }
  })

  it('带工具会话：模型经 dsh 工具层读取工作区文件（权限 guard 放行）', { timeout: 180_000, retry: 2 }, async () => {
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const toolEvents: Array<{ type: string; tool?: string }> = []
    const session = await createDshSession({
      agentDir,
      cwd: root,
      agentId: 'novel-writer',
      scope: { novelId: 'real-novel', sessionId: 'real-session', taskId: 'real-task', hostSurface: 'novel' },
    })
    const unsubscribe = session.subscribe((event: DshSessionEvent) => {
      if (event.type === 'tool_start') toolEvents.push({ type: 'tool_start', tool: event.tool })
      if (event.type === 'tool_end') toolEvents.push({ type: 'tool_end', tool: event.tool })
    })
    try {
      await session.prompt('请调用 read 工具读取 正文/第一章.txt 的内容，然后用一句话概括它。')
      // 模型应至少发起一次 read 工具调用（dsh ToolRuntime 分发 + 绑定表 guard：未绑定即不注册）
      const readCall = toolEvents.find(e => e.tool === 'read')
      expect(readCall).toBeTruthy()
    } finally {
      unsubscribe()
      await session.dispose()
    }
  })

  it('写作参数融入工具：模型调用 count_words 自动取得章节字数区间与核对结果', { timeout: 180_000, retry: 2 }, async () => {
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const toolEvents: string[] = []
    const session = await createDshSession({
      agentDir,
      cwd: root,
      agentId: 'novel-writer',
      scope: { novelId: 'real-novel', sessionId: 'real-session', taskId: 'real-task', hostSurface: 'novel' },
    })
    const unsubscribe = session.subscribe((event: DshSessionEvent) => {
      if (event.type === 'tool_start' && event.tool) toolEvents.push(event.tool)
    })
    try {
      const outcome = await session.prompt('必须调用 count_words 工具统计 正文/第一章.txt 的字数，它会自动按章节字数区间核对；然后原样告诉我回执中 range.min 与 range.max 的值。不要凭印象回答，也不要使用提示词里的任何占位符。')
      expect(toolEvents).toContain('count_words')
      // 工作空间未写 settings.yaml：工具应返回出厂默认区间
      expect(outcome.text).toContain('2100')
      expect(outcome.text).toContain('2500')
    } finally {
      unsubscribe()
      await session.dispose()
    }
  })

  it('写作参数工具：模型调用 get_writing_params 直接读取结构化 JSON（项目覆盖优先，不读取设定文档）', { timeout: 180_000, retry: 2 }, async () => {
    const projectDir = join(root, 'params-project')
    await mkdir(join(projectDir, '.inkmind'), { recursive: true })
    await writeFile(join(projectDir, '.inkmind', 'writing-params.json'), JSON.stringify({
      schemaVersion: 1,
      overrides: { 'novel.chapterWords': { min: 1500, max: 1700 } },
    }), 'utf-8')
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const toolEvents: string[] = []
    const session = await createDshSession({
      agentDir,
      cwd: projectDir,
      agentId: 'novel-writer',
      scope: { novelId: 'real-params-project', sessionId: 'real-params-session', taskId: 'real-params-task', hostSurface: 'novel' },
    })
    const unsubscribe = session.subscribe((event: DshSessionEvent) => {
      if (event.type === 'tool_start' && event.tool) toolEvents.push(event.tool)
    })
    try {
      const outcome = await session.prompt('必须调用 get_writing_params 工具读取当前项目生效的写作参数；然后原样告诉我 novel.chapterWords 的 min、max、unit 与 source 的值，不要读取任何文件，不要凭印象回答。')
      expect(toolEvents).toContain('get_writing_params')
      expect(outcome.text).toContain('1500')
      expect(outcome.text).toContain('1700')
      expect(outcome.text).toContain('word')
      expect(outcome.text).toContain('project')
    } finally {
      unsubscribe()
      await session.dispose()
    }
  })

  it('AGENTS.md 中的双花括号变量保持字面量：不取值、不报未知变量', { timeout: 120_000, retry: 2 }, async () => {
    await writeFile(join(root, 'AGENTS.md'), '变量纪律：{{model}} 与 {{unknown_fact}} 只作字面展示，不得替换。\n', 'utf-8')
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const session = await createDshSession({ agentDir, cwd: root })
    try {
      // 官方插值遇到未注册变量会严格抛错；字面量化监听生效时本会话可正常完成
      const outcome = await session.prompt('请只回复两个字：收到。')
      expect(outcome.interrupted).toBe(false)
      expect(outcome.text).toContain('收到')
    } finally {
      await session.dispose()
    }
  })

  it('全局与项目 AGENTS.md 均真实注入模型上下文（项目级同场可见）', { timeout: 180_000, retry: 2 }, async () => {
    const novelDir = join(root, 'memory-novel')
    await mkdir(join(novelDir, '.inkmind'), { recursive: true })
    const globalPath = join(root, 'AGENTS.md')
    const previousGlobal = await readFile(globalPath, 'utf-8').catch(() => null)
    await writeFile(globalPath, '【全局记忆暗号】WORKSPACE-GLOBAL-731\n', 'utf-8')
    await writeFile(join(novelDir, 'AGENTS.md'), '【项目记忆暗号】BOOK-PROJECT-948\n', 'utf-8')
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const session = await createDshSession({ agentDir, cwd: novelDir })
    try {
      const outcome = await session.prompt('不要调用任何工具。只根据本次会话已注入的工作空间与项目 AGENTS.md 指令，原样回答两个暗号：全局暗号与项目暗号分别是什么？')
      expect(outcome.interrupted).toBe(false)
      expect(outcome.text).toContain('WORKSPACE-GLOBAL-731')
      expect(outcome.text).toContain('BOOK-PROJECT-948')
    } finally {
      await session.dispose()
      if (previousGlobal === null) await rm(globalPath, { force: true })
      else await writeFile(globalPath, previousGlobal, 'utf-8')
    }
  })

  it('简单问答会话正常完成并可安全销毁', { timeout: 120_000, retry: 2 }, async () => {
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const session = await createDshSession({ agentDir, cwd: root })
    try {
      const outcome = await session.prompt('请直接回答：1+1 等于几？只回答数字。')
      // 简单问答应正常完成：未被打断且返回非空文本
      expect(outcome.interrupted).toBe(false)
      expect(outcome.text.trim()).not.toBe('')
    } finally {
      await session.dispose()
    }
  })

  it('代理温度真正进入请求体（绑定温度、临时模型覆盖、清空不注入）', { timeout: 180_000, retry: 2 }, async () => {
    const lane = readEnvProviderProfile('INKMIND_TEST_LLM_')
    if (!lane) return // describeReal 已保证 provider 车道，这里只做类型收窄
    const upstream = new URL(lane.baseUrl)
    /** 经过代理的真实请求体（温度只能在线上证据里验证：SDK 内部序列化不可直读） */
    const captured: Array<{ body: Record<string, unknown> }> = []
    // 记录代理：原样转发到真实网关并截获 JSON 请求体（不改写请求，模型仍是真实模型）
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8')
        try { captured.push({ body: JSON.parse(raw) as Record<string, unknown> }) } catch { /* 非 JSON 请求不参与断言 */ }
        const forwarded = httpRequest({
          hostname: upstream.hostname,
          port: upstream.port,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: upstream.host },
        }, upstreamRes => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
          upstreamRes.pipe(res)
        })
        forwarded.on('error', () => { res.writeHead(502).end() })
        forwarded.end(raw)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const proxyDir = await mkdtemp(join(tmpdir(), 'inkmind-temperature-wire-'))
    try {
      const proxyTarget = {
        ...target!,
        supplier: { ...(target!.supplier as Record<string, unknown>), baseUrl: `http://127.0.0.1:${port}/v1` },
      }
      await seedRealModelProvider(proxyDir, proxyTarget, identityCipher)
      const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
      const runTurn = async (options: Record<string, unknown> = {}) => {
        const session = await createDshSession({ agentDir: proxyDir, cwd: root, agentId: 'novel-writer', ...options })
        try { await session.prompt('只回答一个字：好') } finally { await session.dispose() }
      }
      const completionBodies = () => captured
        .map(item => item.body)
        .filter(body => body.model === lane.modelId)
      await writeRealModelBindings(proxyDir, proxyTarget, { agentIds: ['novel-writer'], temperature: 0.7 })
      await runTurn()
      expect(completionBodies().some(body => body.temperature === 0.7)).toBe(true)
      // 临时模型覆盖不改代理采样配置：同一绑定温度仍然下发
      captured.length = 0
      await runTurn({ modelOverride: target!.bindingModelId })
      expect(completionBodies().some(body => body.temperature === 0.7)).toBe(true)
      // 清空温度 = 不注入：请求体里不存在该键（resume 也不得复活旧值）
      captured.length = 0
      await writeRealModelBindings(proxyDir, proxyTarget, { agentIds: ['novel-writer'] })
      await runTurn()
      expect(completionBodies().length).toBeGreaterThan(0)
      expect(completionBodies().every(body => !('temperature' in body))).toBe(true)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rmWithRetry(proxyDir)
    }
  })
})
