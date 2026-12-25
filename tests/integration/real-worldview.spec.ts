/**
 * 真实模型测试：世界观 → 大纲生成全流程（复现用户报告的三处报错）。
 *
 * 链路：worldview 代理（目录映射 设计/世界观/）→ chat 模式
 *   → runChat（上下文收集 + 提示词 + write 工具）
 *   → 直写落盘 / DONE / 历史持久化全链路断言。
 * 大纲：outline 代理 → 总纲/ 目录 → write 直写落盘。
 * 写入一律直写（审阅提案车道已退役），用户在版本历史里对比与回滚。
 */
import { describe, it, expect, afterAll, beforeAll, beforeEach, afterEach, vi, type TestContext } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
// 真实模型目标与预检（env 注入的 provider 车道）：单一真源 helper
import { identityCipher, isRateLimitErrorText, probeRealModel, resolveRealModelTarget, seedRealModelProvider, writeRealModelBindings } from '../helpers/model-preflight'
import type { WindowManager } from '../../src/main/window-manager.js'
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

// vi.hoisted：mock 工厂引用的变量必须提前声明（项目约定）
const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}))

// app.getPath 指向 mkdtemp 临时目录（beforeAll 赋值）：硬编码 C:/inkmind-fake-userdata 会在
// Windows 上向真实文件系统落盘且跨平台失效（与 workflow-real.spec.ts:32-38 对齐）
// safeStorage 走 identity 密文桩：provider 车道播种的凭据须经真实加解密往返（明文前缀 fail-closed）
const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => fakeUserData.path) },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf-8')),
  },
}))

const sent: Array<{ channel: string; payload: unknown }> = []
let root = ''
let novelDir = ''
let mockWindowManager: WindowManager
const ev = { sender: {} }

// 顶层 await 读取出厂基线（vitest ESM）：任何夹具写入前完成，避免每用例重复读盘
const factoryBindings = await readBundledToolBindings()
const factoryPresets = await readFactoryAgentPresets()

// 兜底清理：beforeEach 中途失败时 afterEach 可能未执行到删除，afterAll 再删一次（force rm 对不存在路径静默）；
// fakeUserData 临时目录同样兜底删除（与 workflow-real.spec.ts:99-102 一致）
afterAll(async () => {
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

beforeAll(async () => {
  if (!configured) return
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-worldview-ud-'))
})

beforeEach(async () => {
  handlers.clear()
  sent.length = 0
  // 版本历史随临时工作区隔离，无需跨用例清理
  root = await mkdtemp(join(tmpdir(), 'inkmind-worldview-'))
  mockRoot.current = root
  novelDir = join(root, '测试小说')
  // 完整工作空间结构（与真实创建小说一致）
  for (const dir of ['设计/世界观', '设计/角色设计', '总纲', '卷纲', '章纲', '正文', '资料库']) {
    await mkdir(join(novelDir, dir), { recursive: true })
  }
  await writeFile(join(novelDir, 'AGENTS.md'), '# AGENTS\n', 'utf-8')
  await mkdir(join(novelDir, '.inkmind', 'agents'), { recursive: true })
  await writeFile(join(novelDir, '.inkmind', 'meta.json'), JSON.stringify({ name: '测试小说' }), 'utf-8')

  const agentDir = join(root, '.inkmind')
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  // 绑定 + 供应商播种：provider 车道写 models.json 供应商条目与 local/auth.json 凭据
  // （identity 密文桩，与产品 SafeStorageHelper 同形往返）
  await writeRealModelBindings(agentDir, target!)
  await seedRealModelProvider(agentDir, target!, identityCipher)
  // 工作空间真源（新契约）：工具绑定/代理配置 = 出厂基线覆盖被测条目后整体写入全量文件；
  // 未写入的文件（skill-bindings.json、directory-mapping.json）缺失回退出厂捆绑
  //（出厂目录映射已含 设计/世界观/→worldview、总纲/→outline 等全部条目）。
  // 工具面 = 绑定表 × 本次运行注册表求交；通用代理不出厂（走注册表全集豁免）
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({
    bindings: {
      ...factoryBindings,
      worldview: ['read', 'write', 'get_selection'],
      'novel-outline': ['read', 'write', 'get_selection'],
    },
  }), 'utf-8')
  // 全量代理配置文件 agent-presets.yml：base 与 worldview 人设按用例覆盖，其余代理沿用出厂
  //（人设覆盖只换身份段 prefix，其余 persona 字段随出厂）
  await writeFile(join(agentDir, 'agent-presets.yml'), serializeAgentPresets({
    base: '你是小说创作助手，用中文回答。',
    agents: {
      ...factoryPresets.agents,
      worldview: { ...factoryPresets.agents.worldview, prefix: '你是世界观设计代理，擅长构建完整的世界观设定。' },
    },
  }), 'utf-8')

  mockWindowManager = {
    getNovelIdByWebContents: vi.fn(() => '测试小说'),
    getNovelCwdByEvent: vi.fn(() => novelDir),
    getNovelCwd: vi.fn(() => novelDir),
    getWebContents: vi.fn(() => ({ send: (channel: string, payload: unknown) => sent.push({ channel, payload }) })),
    onNovelWindowClosed: vi.fn(),
  } as unknown as WindowManager
  const [agentMod, editorMod] = await Promise.all([
    import('../../src/main/ipc/agent.js'),
    import('../../src/main/ipc/editor.js'),
  ])
  agentMod.registerAgentIpc(mockWindowManager)
  editorMod.registerEditorIpc(mockWindowManager)
})

const mockRoot = { current: '' }
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current) }
})

afterEach(async () => {
  if (root) await rmWithRetry(root)
})

/** 等待 agent:done 或 agent:error；超时未收到任何结束事件则返回 false（供断言使用） */
function waitDone(timeoutMs = 240_000): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const start = Date.now()
  const check = () => {
    if (sent.some(s => s.channel === 'agent:done' || s.channel === 'agent:error')) resolve(true)
    else if (Date.now() - start > timeoutMs) resolve(false)
    else setTimeout(check, 50)
  }
  check()
  return promise
}

// 每用例仅发起单次 chat 且 sent 在 beforeEach 清空：取首条终态事件即本轮事件。
// 若未来单用例多次 chat，需改为记录调用前 sent.length 并等待"本轮新增"事件
const donePayload = () => sent.find(s => s.channel === 'agent:done')?.payload
const errorPayload = () => sent.find(s => s.channel === 'agent:error')?.payload

/** 回合终态断言：限流按环境跳过（凭据/地址/协议类错误照常判失败——那是真实缺陷，掩盖不得） */
function expectNoError(ctx: TestContext): void {
  const payload = errorPayload() as { error?: { message?: string } } | undefined
  const message = String(payload?.error?.message ?? '')
  if (payload && isRateLimitErrorText(message)) ctx.skip(`真实模型回合被限流（${message.slice(0, 160)}）`)
  expect(payload, `agent:error 终态：${JSON.stringify(payload)}`).toBeUndefined()
}

// ═══════════════════════════════════════════════════════════
// 世界观生成（用户报告三处报错的场景）
// ═══════════════════════════════════════════════════════════
describeReal('真实模型：世界观生成全流程', () => {
  it('W1: worldview 代理生成世界观设定并写入 设计/世界观/（chat 直写）', { timeout: 300_000, retry: 2 }, async (ctx) => {
    const chat = handlers.get('agent:chat')!
    await chat(ev, {
      agentId: 'novel-worldview',
      text: '请直接使用 write 工具创建 设计/世界观/核心设定.md：内容简短（约100字），包含力量体系、地理格局、历史纪元三句话即可。不要询问，直接写文件。',
      sessionId: 'wv-direct',
    })
    expect(await waitDone()).toBe(true)

    // 断言不失败本身：任务应 DONE 而非 ERROR（报错复现点）
    expectNoError(ctx)
    expect(donePayload()).toBeDefined()
    // 文件真实落盘
    const target = join(novelDir, '设计', '世界观', '核心设定.md')
    expect(existsSync(target)).toBe(true)
    const content = await readFile(target, 'utf-8')
    expect(content.trim().length).toBeGreaterThan(50)
    // file-change 事件（版本提交随写盘在持久化历史中生成）
    expect(sent.some(s => s.channel === 'agent:file-change')).toBe(true)
  })

  it('W2: 浮窗路径（目录映射锁定 worldview）+ write 直写源文件 + 版本快照', { timeout: 300_000, retry: 2 }, async (ctx) => {
    // 底稿先于 chat 写入，避免与上下文收集/基线读取竞态
    const targetFile = join(novelDir, '设计', '世界观', '核心设定.md')
    const original = '（首次生成占位）\n\n力量体系：待补充。\n地理格局：待补充。\n历史纪元：待补充。'
    await writeFile(targetFile, original, 'utf-8')

    const chat = handlers.get('agent:chat')!
    await chat(ev, {
      agentId: 'novel-worldview',
      // 选区与改写指令必须自洽：短篇改写车道按「只替换选中片段」执行，
      // 选区覆盖整篇底稿、要求在选中片段内补齐三部分结构，避免模型在
      // 「只改占位符」与「产出完整设定」之间反复权衡耗尽输出预算
      text: '请只调用 get_selection 与 write：把选中的世界观核心设定改写为约80字的完整设定（保留力量体系、地理格局、历史纪元三部分结构），直接使用 write 写回源文件；不要 read 读取文件，不要询问。',
      sessionId: 'wv-floating',
      sourcePath: '设计/世界观/核心设定.md',
      selectedText: original,
      actionType: 'rewrite',
      floating: true,
    })
    expect(await waitDone()).toBe(true)

    // 任务应成功完成（非错误）
    expectNoError(ctx)
    expect(donePayload()).toBeDefined()
    // 写入一律直写：浮窗同样按浮窗口径直写并即时推 file-change（写入目标锁定 = 源文件本身）
    const written = sent.filter(s => s.channel === 'agent:file-change')
      .map(s => (s.payload as { filePath?: string }).filePath ?? '')
    expect(written.length).toBeGreaterThan(0)
    expect(written.every(path => path.replace(/\\/g, '/') === '设计/世界观/核心设定.md')).toBe(true)
    // 契约 = 模型产物真实替换底稿；长度阈值对真实模型输出脆弱：
    // 简洁模型可能把占位符整行改写删去、只保留后文（曾确定性产出 9 字符），以「占位符消失且内容非空」钉住语义
    const committed = await readFile(targetFile, 'utf-8')
    expect(committed.trim().length).toBeGreaterThan(0)
    expect(committed).not.toContain('（首次生成占位）')
    // 直写即版本快照：版本历史与回滚安全网无需人工确认即已就位
    const versionList = handlers.get('agent:version-list')!
    const versions = await versionList(ev, undefined) as { items: Array<{ filePath: string; source: string }> }
    expect(versions.items.some(item => item.filePath.replace(/\\/g, '/') === '设计/世界观/核心设定.md' && item.source === 'ai')).toBe(true)
  })

  it('W3: 大纲生成（outline → 总纲/）→ write 直写 → 版本快照', { timeout: 300_000, retry: 2 }, async (ctx) => {
    // 先有世界观（大纲的依赖输入）
    await writeFile(join(novelDir, '设计', '世界观', '核心设定.md'), '# 核心设定\n力量体系：灵气修炼九境。\n地理：东荒、西漠、南泽、北原。', 'utf-8')

    const chat = handlers.get('agent:chat')!
    await chat(ev, {
      agentId: 'novel-outline',
      text: '请直接使用 write 工具创建 总纲/00-总纲.md：内容简短（约100字），包含主题、三幕结构、主要冲突。不要询问，直接写文件。',
      sessionId: 'outline-direct',
    })
    expect(await waitDone()).toBe(true)

    expectNoError(ctx)
    const target = join(novelDir, '总纲', '00-总纲.md')
    const content = await readFile(target, 'utf-8').catch(() => '')
    expect(content.trim().length).toBeGreaterThan(50)
    // 直写即版本快照：渲染层版本历史与回滚安全网无需人工确认即已就位
    const versionList = handlers.get('agent:version-list')!
    const versions = await versionList(ev, undefined) as { items: Array<{ filePath: string; source: string }> }
    expect(versions.items.some(item => item.filePath.replace(/\\/g, '/') === '总纲/00-总纲.md' && item.source === 'ai')).toBe(true)
  })
})
