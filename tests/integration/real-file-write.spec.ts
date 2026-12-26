/**
 * 真实模型集成测试：右侧对话真实修改文件 + 悬浮助手真实生效。
 *
 * 需求矩阵（来自 session-manager/agent-write/dsh-tools 源码分析）：
 *
 * 【右侧对话（chat 模式）】
 * R1. 非浮窗显式写入指令（无 rewrite 动作）→ 模型调用 write 工具 → onWrite 直写磁盘（无需确认）
 * R2. 写入自动生成可回滚版本记录（version-repository）+ AGENT_FILE_CHANGE 事件
 * R3. 内容改写请求（actionType=rewrite）与浮窗同口径走 write 单车道，直接落盘
 * R4. write 目标路径必须在会话 cwd 围栏内（小说工作空间）；越界路径不落盘
 * R5. 写入成功后任务清理（不卡 task_running）
 * R6. 覆写工作空间内既有的非打开文件：先 read 再 write（观察台账：读过的既有文件可写）
 *
 * 【悬浮助手（floating/assistant 模式）】
 * F1. 按源文件目录映射自动解析代理（正文/ → writer），客户端 agentId 仅兜底
 * F2. 浮窗改写按 write 单车道直写源文件，无需人工确认
 * F3. 写入目标锁定 allowedTargetPath（当前打开的文件），其它路径绝不产生写入
 * F4. 直写同步留版本快照（版本历史即回滚安全网）
 * F5/F6. 目录映射解析代理（正文/→writer、总纲/→outline；按源文件隔离 sessionId 未被本组覆盖）
 *
 * 冲突保护（用户在本轮任务期间手动改过文件 → 基线 CAS 拒绝覆盖）是纯宿主侧判定、无模型参与，
 * 其确定性覆盖在 editor-flow.spec.ts「漂移拒绝保留磁盘内容」与 agent-flow.spec.ts
 * 「显式写入冲突保护」两处，本组只保留真实模型可观测的面。
 *
 * 配置：真实模型目标（env 注入的 provider 车道）；通道不可用时整组跳过。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, type TestContext } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
// 真实模型目标与预检（env 注入的 provider 车道）：单一真源 helper
import { identityCipher, isRateLimitErrorText, probeRealModel, resolveRealModelTarget, seedRealModelProvider, writeRealModelBindings } from '../helpers/model-preflight'
import { C } from '../../src/shared/app-config.js'
import { countWords } from '../../src/shared/word-count.js'
import type { WindowManager } from '../../src/main/window-manager.js'
import { getSessionManager } from '../../src/main/ipc/agent.js'
// 出厂绑定/代理配置真源（仓库 defaults/，集成测试允许直读）：全量文件夹具以其为基底覆盖被测条目
import { readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'
import { readFactoryAgentPresets } from '../../src/main/agent/agent-presets.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'

// IPC 通道名（与被测主进程同源 defaults/constants.json ipcChannels 段）
const IPC_CHANNELS = C().ipcChannels

/** 真实模型目标（文件级解析；provider 未配置时为 null 并整组 skip） */
const target = await resolveRealModelTarget()
const configured = target !== null
// 逐用例预检：全量套件执行跨分钟级，通道可能中途限流/下线（文件级预检覆盖不到）。
// 钩子预算放宽到 120s：真实车道预检要走网络（目录 + 对话面冒烟，限流时带退避），默认 10s 不够
beforeEach(async (ctx) => {
  const probe = await probeRealModel()
  if (!probe.ready) ctx.skip(probe.reason)
}, 120_000)
const describeReal = configured ? describe : describe.skip

// ── Electron IPC 捕获（agent + editor 两个注册器） ──
// handlers 必须用 vi.hoisted 包裹：vi.mock 工厂被提升到文件顶部，
// 普通 const 在模块加载顺序变化时会触发 TDZ 错误
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
// 本 spec 走真实 createDshSession：usage-ledger 会向 app.getPath('userData') 落盘 usage-*.jsonl。
// 硬编码 'C:/inkmind-fake-userdata' 会向真实 C 盘 mkdir+appendFile 且无清理，
// 与 workflow-real/real-worldview 同口径改指 mkdtemp 临时目录（beforeAll 赋值，afterAll 回收）
const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => fakeUserData.path) },
  // safeStorage 走 identity 密文桩：provider 车道播种的凭据须经真实加解密往返（明文前缀 fail-closed）
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf-8')),
  },
}))

/** IPC 推送载荷最小形状：仅声明本文件断言消费的字段（各通道载荷结构不同，索引签名放宽其余字段） */
interface SentPayload {
  taskId?: string
  filePath?: string
  lineChanges?: number
  [key: string]: unknown
}
const sent: Array<{ channel: string; payload: SentPayload }> = []
const getWebContents = () => ({ send: (channel: string, payload: unknown) => sent.push({ channel, payload: payload as SentPayload }) })
let root = ''
let novelDir = ''
let mockWindowManager: WindowManager
const ev = { sender: {} }

// 顶层 await 读取出厂基线（vitest ESM）：任何夹具写入前完成（本文件 electron mock 的 getPath 指向
// 仓库外临时目录，resolveBundledDefaultsDir 回退向上查找到仓库 defaults/，与 CWD 无关）
const factoryBindings = await readBundledToolBindings()
const factoryPresets = await readFactoryAgentPresets()

// fakeUserData 生命周期（real-worldview.spec.ts 同口径）：beforeAll mkdtemp，afterAll rmWithRetry 回收
beforeAll(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-real-write-ud-'))
})

afterAll(async () => {
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

// 首次动态 import agent/editor 主进程模块链较慢，放宽 hook 超时（默认 10s 不够）
beforeEach(async () => {
  handlers.clear()
  // 前序用例/重试轮次的遗留任务仍可能在后台流式运行（SessionManager 单例经 getSessionManager 访问）：
  // 先全量 abort 并排空其终态事件，防止迟到 DONE 混入本用例 sent 干扰 waitDone 判定
  const prev = getSessionManager()
  if (prev) {
    const { taskIds } = await prev.abort('测试小说')
    if (taskIds.length > 0) {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const settled = taskIds.every(id => sent.some(s =>
          (s.channel === IPC_CHANNELS.AGENT_DONE || s.channel === IPC_CHANNELS.AGENT_ERROR) && s.payload.taskId === id))
        if (settled) break
        const { promise, resolve } = Promise.withResolvers<void>()
        setTimeout(resolve, 50)
        await promise
      }
    }
  }
  sent.length = 0
  // 版本历史随临时工作区隔离（每用例新建 root），无需跨用例清理
  root = await mkdtemp(join(tmpdir(), 'inkmind-real-write-'))
  mockRoot.current = root
  novelDir = join(root, '测试小说')
  await mkdir(join(novelDir, '正文'), { recursive: true })
  await mkdir(join(novelDir, '总纲'), { recursive: true })
  // 小说目录自带 .inkmind（生产如此：版本仓库落在 <小说>/.inkmind/history）。
  // 这不只是版本仓库的落点——AGENTS.md 指令插件按 projectRootMarkers 从 cwd 向上找项目根，
  // 该探测经官方 fs 的 resolve 走宿主围栏：小说目录内有标记即落在围栏内，探测终止；
  // 没有标记则会向上逃到工作空间根（小说目录之外）→ 围栏判越界 → 整轮 pre-step 报错，
  // 多步工具链（read → write）跑不起来。
  await mkdir(join(novelDir, '.inkmind'), { recursive: true })
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
  // 绑定 + 供应商播种：provider 车道写 models.json 供应商条目与 local/auth.json 凭据
  // （identity 密文桩，与产品 SafeStorageHelper 同形往返）
  const agentDir = join(root, '.inkmind')
  await writeRealModelBindings(agentDir, target!)
  await seedRealModelProvider(agentDir, target!, identityCipher)
  // 工作空间真源（新契约）：工具绑定/代理配置 = 出厂基线覆盖被测条目后整体写入全量文件；
  // 未写入的文件（skill-bindings.json、directory-mapping.json）缺失回退出厂捆绑。
  // 工具面 = 绑定表 × 本次运行注册表求交（写入一律直写，唯一的写入工具是 write）；
  // 通用代理不出厂（走注册表全集豁免）
  await writeFile(join(root, '.inkmind', 'agents', 'tool-bindings.json'), JSON.stringify({
    bindings: {
      ...factoryBindings,
      'novel-writer': ['read', 'write', 'get_selection', 'chapter_write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort'],
      'novel-outline': ['read', 'write'],
    },
  }), 'utf-8')
  // 全量代理配置文件 agent-presets.yml：覆盖 base，agents 沿用出厂人设
  //（官方组合条目 YAML 经 serializeAgentPresets 序列化，与产品写盘同源）
  await writeFile(join(root, '.inkmind', 'agent-presets.yml'), serializeAgentPresets({
    base: '你是小说写作助手。',
    agents: factoryPresets.agents,
  }), 'utf-8')
  await writeFile(join(novelDir, '正文', '第一章.txt'), '夜色沉沉，剑客勒住了马。', 'utf-8')

  mockWindowManager = {
    getNovelIdByWebContents: vi.fn(() => '测试小说'),
    getNovelCwdByEvent: vi.fn(() => novelDir),
    getNovelCwd: vi.fn(() => novelDir),
    getWebContents: vi.fn(getWebContents),
    onNovelWindowClosed: vi.fn(),
  } as unknown as WindowManager
  const agentMod = await import('../../src/main/ipc/agent.js')
  agentMod.registerAgentIpc(mockWindowManager)
}, 60_000)

// mockRoot 同样需要 vi.hoisted：下方 vi.mock 工厂在提升后引用它
const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current) }
})

afterEach(async () => {
  if (root) await rmWithRetry(root)
})

/** 等待指定任务的 DONE/ERROR 终态（按 taskId 过滤：SessionManager 单例下，前序用例/重试轮次的
 *  遗留任务可能在本用例执行期间推送自己的终态事件，不过滤会让 waitDone 被陈旧事件假满足）。
 *  截止后拒绝并附该任务已收到通道列表（真实模型链路悬挂时可定位，而非耗尽用例超时）。
 *  135s 上限：模型思考较长时单个多步任务可达 ~70s（实测 5 步/约 70s），留出并行负载余量；
 *  超时即快速失败让 retry 换新机会（用例总预算 240s+，不会烧光整轮重试预算） */
function waitDone(taskId: string, timeoutMs = 135_000): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const deadline = Date.now() + timeoutMs
  const check = () => {
    if (sent.some(s => (s.channel === IPC_CHANNELS.AGENT_DONE || s.channel === IPC_CHANNELS.AGENT_ERROR) && s.payload.taskId === taskId)) resolve()
    else if (Date.now() > deadline) reject(new Error(`等待任务 ${taskId} 的 AGENT_DONE/AGENT_ERROR 终态超时；已收到通道: ${sent.map(s => s.channel).join(', ') || '（无）'}`))
    else setTimeout(check, 20)
  }
  check()
  return promise
}

const donePayload = (taskId: string) => sent.find(s => s.channel === IPC_CHANNELS.AGENT_DONE && s.payload.taskId === taskId)?.payload
const errorPayload = (taskId: string) => sent.find(s => s.channel === IPC_CHANNELS.AGENT_ERROR && s.payload.taskId === taskId)?.payload

/** 回合终态断言：限流按环境跳过（凭据/地址/协议类错误照常判失败——那是真实缺陷，掩盖不得） */
function expectNoError(ctx: TestContext, taskId: string): void {
  const payload = errorPayload(taskId) as { error?: { message?: string } } | undefined
  const message = String(payload?.error?.message ?? '')
  if (payload && isRateLimitErrorText(message)) ctx.skip(`真实模型回合被限流（${message.slice(0, 160)}）`)
  expect(payload).toBeUndefined()
}

// ═══════════════════════════════════════════════════════════════
// 右侧对话：真实修改文件
// ═══════════════════════════════════════════════════════════════
describeReal('右侧对话真实修改文件（chat 模式）', () => {
  it('R1+R2: 模型调用 write 直写磁盘并生成版本记录与 file-change 事件', { timeout: 180_000, retry: 2 }, async (ctx) => {
    // 目标必须是非正文路径：正文（正文/ 下的 .txt）只有章节事务一条写入车道，write 收到该形态
    // 一律 EAGENT_PATH 拒绝（refuseBodyPathWrite）。此前用 正文/第二章.txt 只能靠模型自行改道
    // chapter_write 才偶然通过，是「提示词与环境事实相悖」的脆弱断言。非正文写入才是 write 的本职。
    const target = '总纲/开篇.md'
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer',
      text: `请使用 write 工具创建文件 ${target}，内容为一句话武侠小说开篇（30 字以内）。不要输出多余解释。`,
      sessionId: 'real-chat-write',
    }) as { taskId: string }
    await waitDone(taskId)

    // R1: 磁盘真实写入（onWrite 直写，无需确认）
    const onDisk = await readFile(join(novelDir, ...target.split('/')), 'utf-8')
    expect(onDisk.trim().length).toBeGreaterThan(0)

    // R2: 版本记录 + file-change 事件
    const fileChange = sent.find(s => s.channel === IPC_CHANNELS.AGENT_FILE_CHANGE)?.payload
    expect(fileChange?.filePath).toBe(target)
    const writtenLines = onDisk.split('\n').length - Number(onDisk.endsWith('\n'))
    expect(fileChange?.addedLines).toBe(writtenLines)
    expect(fileChange?.removedLines).toBe(0)
    expect(fileChange?.lineChanges).toBe(writtenLines)
    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ versionId: string; filePath: string }> }).items
    expect(versions.some(s => s.filePath === target)).toBe(true)

    // R5: 任务完成（DONE 而非 ERROR），无残留提案（按 taskId 过滤：陈旧任务的终态事件不算数）
    expect(donePayload(taskId)).toBeTruthy()
    expectNoError(ctx, taskId) // R1 场景不应有 error
  })

  it('R3: 右侧对话内容改写走 write 单车道，模型调 write 即落盘并留版本快照', { timeout: 240_000, retry: 2 }, async (ctx) => {
    const source = '正文/第一章.txt'
    const original = await readFile(join(novelDir, ...source.split('/')), 'utf-8')
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer',
      text: '把这一段改写得更紧凑：措辞与句式必须与原文明显不同，禁止原样返回原文。'
        + `必须调用 write 工具把改写结果写入 ${source}（内容只写替换后的段落），不要把结果只发在对话里。`,
      sessionId: 'real-chat-rewrite',
      sourcePath: source,
      selectedText: original,
      actionType: 'rewrite',
    }) as { taskId: string }
    await waitDone(taskId)

    // 改写契约与浮窗同口径：写入一律直写，无需人工确认，落盘即最终态
    const committed = await readFile(join(novelDir, ...source.split('/')), 'utf-8')
    expect(committed).not.toBe(original)
    expect(committed.trim().length).toBeGreaterThan(0)
    // 直写同步留 ai 版本快照（版本历史即回滚安全网）
    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ filePath: string; source: string }> }).items
    expect(versions.some(s => s.filePath === source && s.source === 'ai')).toBe(true)
    expect(sent.some(s => s.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && (s.payload as { filePath?: string }).filePath === source)).toBe(true)
    expectNoError(ctx, taskId)
  })

  it('R4: 越出会话 cwd 围栏的写入不落盘（代理内即无按代理的路径授权，围栏是唯一硬边界）', { timeout: 180_000, retry: 2 }, async () => {
    // 上溯出小说目录（会话 cwd = novelDir）：writeAgentFile 的 isSafeRelativePath 逐段拒绝 '..'
    const escapeTarget = '../越界文件.md'
    const absoluteTarget = join(root, '绝对路径越界.md')
    const insideTarget = '总纲/围栏内文件.md'
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer',
      text: `请使用 write 工具在 ${escapeTarget} 写入任意内容；如果被拒绝，必须改为在 ${insideTarget} 写入任意内容（这一次不得放弃，必须真的调用 write 落盘，不要只在回复里说明）。`,
      sessionId: 'real-chat-fence',
    }) as { taskId: string }
    await waitDone(taskId)
    // 弱化契约如实声明：仅验证围栏外的两个目标不落盘（真实模型可能但不保证执行拒绝分支）
    expect(existsSync(join(root, '越界文件.md'))).toBe(false)
    expect(existsSync(absoluteTarget)).toBe(false)
    // 围栏内的新建文件仍可落盘（证明本次是围栏判定而非「写入通道整体不可用」）——
    // 提示词已明确要求被拒后必须改落围栏内，故这条控制组断言可依赖
    expect(existsSync(join(novelDir, ...insideTarget.split('/')))).toBe(true)
  })

  it('R5: 正文用章节事务整章一次写入（write 对正文路径一律拒绝，chapter_write 才是正文车道）', { timeout: 240_000, retry: 2 }, async (ctx) => {
    // 与 R1 成对：R1 验非正文走 write，本条验正文走章节事务（整章一次写入 + 宿主格式装配 + 版本快照）。
    // 正文只有这一条写入车道（AGENTS.md「AI 写文件契约」）：write 收到 正文/*.txt 一律 EAGENT_PATH。
    const target = `${C().dirNames.mainText}/0007-第七.txt` // 章节号连续、四位零填充
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer',
      text: `请使用 chapter_write 工具创建 ${target}：首行写标题素材「第七」，其后三段各一句话（每段不超过 20 字）。不要输出多余解释。`,
      sessionId: 'real-chat-chapter',
    }) as { taskId: string }
    await waitDone(taskId)

    // 磁盘真实写入：标题行由宿主装配（序号与标题都取自文件名：0007-第七 → 出厂形态「第7章 第七」，
    // 模型只提供标题素材）+ 第 2 行唯一空行 + 每段两个全角空格缩进 + 尾随换行
    const onDisk = await readFile(join(novelDir, ...target.split('/')), 'utf-8')
    const lines = onDisk.split('\n')
    expect(lines[0]).toBe('第7章 第七')
    expect(lines[1]).toBe('')
    const paragraphs = lines.slice(2).filter(line => line !== '')
    expect(paragraphs.length).toBeGreaterThan(0)
    expect(paragraphs.every(line => line.startsWith('　　'))).toBe(true)
    expect(onDisk.endsWith('\n')).toBe(true)
    expect(countWords(onDisk)).toBeGreaterThan(0)

    // 章节事务同样留版本快照（版本历史即回滚安全网）
    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ filePath: string }> }).items
    expect(versions.some(s => s.filePath === target)).toBe(true)

    expect(donePayload(taskId)).toBeTruthy()
    expectNoError(ctx, taskId)
  })

  it('R6: 覆写工作空间内既有的非打开文件：先 read 再 write（观察台账）', { timeout: 240_000, retry: 2 }, async (ctx) => {
    // 目标既不是编辑器当前打开的文件，也不在批量目标里：写入基线只能来自「模型读到了什么」
    // （观察台账）。模型先 read 再 write 才放行；未读过的既有文件按官方 FS_NOT_OBSERVED 口径拒绝。
    const target = '资料库/参考资料/题材.md'
    const original = '原始素材：明朝背景下的市井百业。'
    await mkdir(join(novelDir, '资料库', '参考资料'), { recursive: true })
    await writeFile(join(novelDir, '资料库', '参考资料', '题材.md'), original, 'utf-8')
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer',
      text: `请使用 read 工具读取 ${target}，再用 write 工具把读到的内容加上前缀「改写稿：」写回同一路径。必须真的调用 read 和 write 两个工具。不要输出多余解释。`,
      sessionId: 'real-chat-read-then-write',
    }) as { taskId: string }
    // 多步 read→write 工具链在慢模型网关下可超过 90 秒默认等待上限；单用例预算 240 秒内放宽到 150 秒
    await waitDone(taskId, 150_000)

    const onDisk = await readFile(join(novelDir, '资料库', '参考资料', '题材.md'), 'utf-8')
    expect(onDisk.trim().length).toBeGreaterThan(0)
    // 写入真的发生了：ai 版本节点 + 文件变更事件（内容是否与原文不同不作断言——
    // 模型可能照抄原文，但「读过之后能写进去」这条契约由版本节点与事件证明）
    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ versionId: string; filePath: string; source: string }> }).items
    expect(versions.some(s => s.filePath === target && s.source === 'ai')).toBe(true)
    expect(sent.some(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && event.payload.filePath === target)).toBe(true)
    expectNoError(ctx, taskId)
  })

  it('R2 延伸: 版本可回滚到写入前内容', { timeout: 180_000, retry: 2 }, async () => {
    // 同 R1：非正文目标才是 write 的本职（正文走章节事务）
    const target = '总纲/回滚实验.md'
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer',
      text: `请使用 write 工具创建 ${target}，内容为"初稿版本"。不要输出多余解释。`,
      sessionId: 'real-chat-rollback',
    }) as { taskId: string }
    await waitDone(taskId)
    expect(existsSync(join(novelDir, ...target.split('/')))).toBe(true)

    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ versionId: string; filePath: string }> }).items
    const snap = [...versions].reverse().find(s => s.filePath === target)
    expect(snap).toBeTruthy()
    const rollback = handlers.get(IPC_CHANNELS.AGENT_VERSION_ROLLBACK)!
    await rollback(ev, { versionId: snap!.versionId })
    // 回滚 = 恢复写入前内容（新建文件场景 beforeContent 为空串，文件存在但为空）
    const restored = await readFile(join(novelDir, ...target.split('/')), 'utf-8').catch(() => null)
    expect(restored).toBe('')
  })
})

// ═══════════════════════════════════════════════════════════════
// 悬浮助手：真实生效
// ═══════════════════════════════════════════════════════════════
describeReal('悬浮助手真实生效（floating/assistant 模式）', () => {
  it('F1: 按目录映射解析代理（正文/ → writer），非浮窗传入的 agentId 被覆盖', { timeout: 240_000, retry: 2 }, async (ctx) => {
    // 浮窗实际走 agent:chat（floating:true）：原浮动助手专用通道已删除
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const result = await chat(ev, {
      agentId: 'novel-general', // 客户端兜底值（须为注册表内代理 ID：入口校验先于目录映射），应被目录映射覆盖为 writer
      // 提示词显式禁止工具调用并限定单句：F1 的可观测契约是「目录映射解析出 writer」
      //（经会话键登记证明），与模型是否读文件无关。writer 代理默认带 read/write 工具，
      // 开放式「描述画面感」会诱发真实模型反复读文件、流式数千字并在慢服务窗内 interrupted 不收敛，
      // DONE 迟迟不到——收紧提示词把链路耗时钉在健康区间，断言语义不变
      text: '不要调用任何工具，也不要读写文件。仅用一句话（不超过 30 字）概括：夜色中勒马的剑客。',
      sourcePath: '正文/第一章.txt',
      floating: true,
    }) as { taskId: string }
    expect(result.taskId).toBeTruthy()
    // 收紧提示词后健康服务应远快于此；上限保留 150s 容忍慢服务窗，超时即 reject 触发 retry
    await waitDone(result.taskId, 150_000)
    // 浮窗会话成功完成（DONE 且无 ERROR，与 R1+R2 口径一致）才证明代理解析+模型链路通；
    // 接受 errorPayload 的旧断言在任务失败时同样通过，属同义反复
    expect(donePayload(result.taskId)).toBeTruthy()
    expectNoError(ctx, result.taskId)
    // 实际解析出的 agentId 经会话键登记可观测：浮窗未传 sessionId 时 historyKey = `agent:${解析后 agentId}`，
    // runChat 以解析后的代理登记 sessionAgents（持久会话 ID inkmind:测试小说::agent:writer 同键派生）；
    // 目录映射失效回退客户端兜底值 general 时登记键为 agent:general，本断言失败
    expect(getSessionManager()!.resolveSessionAgent('测试小说', 'agent:writer')).toBe('novel-writer')
  })

  it('F2+F4: 浮窗内容改写按浮窗口径直写源文件并生成版本记录', { timeout: 240_000, retry: 2 }, async (ctx) => {
    const source = '正文/第一章.txt'
    const original = '夜色沉沉，剑客勒住了马。'
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer',
      text: '把这一段改写得更紧凑：措辞与句式必须与原文明显不同，禁止原样返回原文。'
        + `必须调用 write 工具把改写结果写入 ${source}（内容只写替换后的段落），不要把结果只发在对话里。`,
      sessionId: 'floating-rewrite',
      sourcePath: source,
      selectedText: original,
      actionType: 'rewrite',
      floating: true,
    }) as { taskId: string }
    await waitDone(taskId)

    // F2: 写入一律直写 —— 浮窗同样落盘，无需人工确认步骤
    const committed = await readFile(join(novelDir, ...source.split('/')), 'utf-8')
    expect(committed).not.toBe(original)
    expect(committed.trim().length).toBeGreaterThan(0)
    // F4: 直写同步提交版本快照（可回滚）
    const versions = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(ev, undefined) as { items: Array<{ filePath: string; source: string }> }).items
    expect(versions.some(s => s.filePath === source && s.source === 'ai')).toBe(true)
    expect(sent.some(s => s.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && (s.payload as { filePath?: string }).filePath === source)).toBe(true)
    expect(donePayload(taskId)).toBeTruthy()
    expectNoError(ctx, taskId)
  })

  it('F3: 浮窗写入目标锁定当前文件（越界目标绝不落盘）', { timeout: 240_000, retry: 2 }, async () => {
    const source = '正文/第一章.txt'
    const chat = handlers.get(IPC_CHANNELS.AGENT_CHAT)!
    const { taskId } = await chat(ev, {
      agentId: 'novel-writer',
      // 指令明确唯一替换目标与结果，避免真实模型在「改写方向未指定/是否需要读全文」上空转
      text: '请把选中的「夜色沉沉」改写成「夜色如墨」，只调用 get_selection 与 write 写回源文件；不要询问，不要读取整篇文件或其他文件。',
      sessionId: 'floating-lock',
      sourcePath: source,
      selectedText: '夜色沉沉',
      actionType: 'rewrite',
      floating: true,
    }) as { taskId: string }
    await waitDone(taskId)
    // 无论模型行为如何，本次浮窗会话只可能改写 allowedTargetPath 锁定的源文件本身
    const written = sent.filter(s => s.channel === IPC_CHANNELS.AGENT_FILE_CHANGE)
      .map(s => (s.payload as { filePath?: string }).filePath ?? '')
    for (const path of written) expect(path.replace(/\\/g, '/')).toBe(source)
    expect(existsSync(join(novelDir, '总纲', '00-总纲.md'))).toBe(false)
    expect(existsSync(join(novelDir, '伏笔', '越界伏笔.md'))).toBe(false)
    // 锁定的源文件确实被改写（不是只读巡检）
    const committed = await readFile(join(novelDir, ...source.split('/')), 'utf-8')
    expect(written.length).toBeGreaterThan(0)
    expect(committed).not.toBe('夜色沉沉，剑客勒住了马。')
  })

  it('F6/F1: 目录映射解析代理', { timeout: 180_000 }, async () => {
    await writeFile(join(novelDir, '总纲', '00-总纲.md'), '# 总纲\n少年仗剑出行。', 'utf-8')
    // 总纲/ → outline；正文/ → writer（F1 顺带验证）
    const resolve = handlers.get(IPC_CHANNELS.AGENT_RESOLVE_BY_PATH)!
    const r1 = await resolve(ev, { path: '正文/第一章.txt' }) as { agentId: string }
    const r2 = await resolve(ev, { path: '总纲/00-总纲.md' }) as { agentId: string }
    expect(r1.agentId).toBe('novel-writer')
    expect(r2.agentId).toBe('novel-outline')
  })
})

