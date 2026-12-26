/**
 * 悬浮写作助手 + 选区改写 + 右键文章重写：端到端闭环验证（本地 mock LLM，确定性断言）。
 *
 * 链路（真实模型版见 floating-assistant-real.spec.ts），按执行顺序列举：
 *  A. 悬浮窗：打开/关闭、绑定状态、空状态、输入可用性。
 *  B. 选区改写：选中 → 浮窗选区卡片（浮窗打开时选区悬浮栏被抑制）→ 快捷按钮 →
 *     流式 → write 直写落盘（仅选中段被替换）→ 编辑器同步 → 浮窗消息文件变更行 →
 *     版本历史恢复回原文，再恢复回改写内容。
 *  D. 停止按钮：浮窗流式进行中显示停止按钮，点击后中止任务、发送按钮恢复、不产生写入。
 *  C. 右键文章重写：目录树正文文件右键 → 设置对话框（四组选项卡片 + 自定义滑杆）→
 *     提交 → 浮窗登记任务 → 直写落盘；编辑器右键入口可用；清空对话（C3，物理位于 E1 之后）。
 *  E. 深度思考卡：严格按执行顺序渲染在正文之前（E1）。
 *  G. 选区快捷动作（0.9.2 悬浮窗交互优化）：选中 → 选区栏点「润色」→ 悬浮窗自动打开、
 *     提示词自动提交并开跑（G1）；换一段再优化 → 悬浮窗只剩本轮对话与状态，上一轮不残留（G2）；
 *     任务运行中关闭再打开 → 进度可见，在途对话不被清空（G3）。
 *
 * mock 走「模型真的发工具调用」：内容改写请求按系统提示里的改写指令声明发一次 write
 * （目标路径从「file_path 必须为 …」抽取，替换文本按请求分支生成），工具结果回灌后的
 * 下一次请求收尾。剧本游标按本轮真实提示词文本分桶（key = 提示词全文），
 * 同一请求的续轮不会重复发工具；慢速中止请求与普通问答请求只回文本。
 *
 * 正文夹具一律是合规正文（标题行 + 第 2 行唯一空行 + 每段两个全角空格缩进 + 尾随换行）：
 * AI 写入经 shared/body-format 的装配器，喂不合规种子会被整篇重排，断言将无从分辨
 * 「选区替换」与「整篇重排」两件事。
 */
import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { novelDir } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'
import { factoryToolBindingsWith } from './fixtures/factory-json'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'
import { writeAgentPresetsFixture } from './helpers/agent-presets'
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { expandChatProcess } from './helpers/chat-process'

test.describe.configure({ mode: 'serial' })
// 选区改写闭环每步都要过完整 dsh 回合与直写落盘：60s 文件级预算只够顺利时的链路，
// 系统繁忙下写入到达本身就要 30s+，报出的是超时而非契约失败。放宽到 180s。
test.setTimeout(180_000)

let AGENT: FactoryAgentLabels
let session: ElectronSession
let workspace: Page
let mockServer: http.Server
const novelName = '悬浮助手闭环小说'
// 端口 0 由系统分配，避免固定端口被占用时静默挂起；实际端口在 listen 后读取
let mockPort = 0

/** 提示词文本 → 替换文本（mock 剧本取值函数；纯函数，便于复用同一口径） */
function mockReply(userText: string): string {
  // 慢速标记：返回长文本，保证停止按钮有可点击的流式窗口
  if (isSlowRequest(userText)) {
    // 「慢速长窗」是给「关闭再打开看进度」这类用例留的更长流式窗口（普通慢速用例 8 段够用）
    return '这是一段用于停止按钮测试的超长流式回复内容。'.repeat(userText.includes('慢速长窗') ? 30 : 8)
  }
  // 选区不再拼进提示词：快捷动作以 get_selection 说明选区，输入框改写以「选中内容」指代。
  // 替换文本不逐字回显原文：回显会让原选中段仍是替换结果的子串，
  // 「原段已被替换」这条断言就无法判定。
  if (userText.includes('get_selection') || userText.includes('选中')) {
    return POLISHED_PARAGRAPH
  }
  if (userText.includes('请重写')) {
    return '【文章重写】整篇内容已被重写，风格统一、节奏更稳。'
  }
  // 顺序验证：内联 think 块必须被归一为深度思考卡，且渲染在正文之前
  if (userText.includes('顺序验证')) {
    return '<thinking>先梳理用户意图与上下文约束。</thinking>正式回答内容：悬浮窗按执行顺序渲染。'
  }
  return '这是 mock 模型的普通回复。'
}

/** dsh 消息 content 为文本块数组（非纯字符串），统一抽取文本 */
function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(block => (block && typeof block === 'object' && (block as { type?: string; text?: unknown }).type === 'text' ? String((block as { text?: unknown }).text ?? '') : '')).join('')
  }
  return ''
}

/**
 * 真实提示词：dsh 会在用户消息后追加「runtime-context 快照」用户消息，需跳过它；
 * 持久会话历史会携带旧轮 user 消息（官方栈 resume 语义），剧本分支判定只看本轮（最后一条真实 user），
 * 否则旧轮选区/慢速标记会污染后续回合的分支选择
 */
function extractPromptText(messages: Array<{ role: string; content?: unknown }>): string {
  const userTexts = messages.filter(m => m.role === 'user').map(m => extractContentText(m.content))
  const real = userTexts.filter(t => !t.startsWith('Current runtime context') && !t.startsWith('<system-reminder>'))
  return real[real.length - 1] ?? userTexts[userTexts.length - 1] ?? ''
}

/**
 * 改写指令声明的目标路径（session-manager buildRewriteInstruction 的唯一形态「file_path 必须为 …，…」）
 *  → 该轮是内容改写请求，模型要真的发 write 工具调用；其余请求只回文本。
 * 全消息扫描（system + user）：改写指令由 dsh 装配进系统提示，而系统提示的投递形态
 * （system 消息 / 首个 user 消息）不保证一致，按角色收敛会漏读。
 */
function rewriteTargetOf(messages: Array<{ role: string; content?: unknown }>): string | null {
  return messages.map(m => extractContentText(m.content)).join('\n').match(/file_path 必须为 (\S+?)，/)?.[1] ?? null
}

/** 提示词含「慢速」标记时逐块延迟输出（停止按钮测试需要可点击的流式窗口） */
function isSlowRequest(text: string): boolean {
  return text.includes('慢速')
}

const slowDelay = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

/** 已发过 write 的剧本桶：不再按提示词全文去重（零变量后同一动作的提示词恒同）；
 *  改为按「本轮最后一条消息不是 tool 结果」判定是否新回合，续轮只收尾不再发工具。 */
const issuedWrites = new Set<string>()

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    // 按 Buffer 累积、'end' 时一次性 UTF-8 解码：逐 chunk 字符串拼接会在多字节字符跨 chunk 时产生 U+FFFD
    const chunks: Buffer[] = []
    req.on('data', chunk => { chunks.push(chunk as Buffer) })
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf-8')
      res.on('error', () => { /* 客户端中止（如点击停止）时忽略写入错误 */ })
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'test', object: 'model' }] }))
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        let parsed: { messages?: Array<{ role: string; content?: unknown }>; stream?: boolean } = {}
        try { parsed = JSON.parse(body) } catch { /* 解析失败用默认回复 */ }
        const messages = parsed.messages ?? []
        const userText = extractPromptText(messages)
        const rewriteTarget = rewriteTargetOf(messages)
        const reply = mockReply(userText)
        const slow = isSlowRequest(userText)
        // 新回合（最后一条是 user/system）才发 write；工具结果续轮只收尾，避免重复写盘。
        // 不能按提示词全文去重：零变量后同一快捷动作每一轮的提示词完全相同。
        const lastRole = messages[messages.length - 1]?.role
        const sendWrite = rewriteTarget !== null && lastRole !== 'tool'
        if (sendWrite) issuedWrites.add(userText)
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'test' }
          const sse = (delta: Record<string, unknown>, finish: string | null) =>
            res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
          sse({ role: 'assistant', content: '' }, null)
          if (sendWrite) {
            // 慢速 + 改写同现时先慢速吐文本、再发 write 工具调用：write 若在流一开始就下达，
            // 「中止不落盘」只能靠抢在工具执行前点击（重载下必翻车——实测 D1 偶发磁盘被改写）。
            // 预热窗口给足了中止点击的时间，其余场景（无慢速标记）行为不变。
            if (slow) {
              const warmup = '正在准备改写这段选中文字。'.repeat(4)
              for (let i = 0; i < warmup.length; i += 6) {
                sse({ content: warmup.slice(i, i + 6) }, null)
                await slowDelay(150)
              }
            }
            // write 工具调用：目标路径取自改写指令声明，content 取本轮替换文本
            sse({ tool_calls: [{ index: 0, id: `call-${Date.now()}`, type: 'function', function: { name: 'write', arguments: JSON.stringify({ file_path: rewriteTarget, content: reply }) } }] }, 'tool_calls')
          } else {
            for (let i = 0; i < reply.length; i += 6) {
              sse({ content: reply.slice(i, i + 6) }, null)
              if (slow) await slowDelay(150)
            }
            sse({}, 'stop')
          }
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: `chatcmpl-${Date.now()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'test',
          choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
    })
  })
  // error 事件（如 EADDRINUSE）必须 reject，否则 Promise 永不结算、beforeAll 静默挂起
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server))
  return promise
}

/** 把 mock 供应商 + 代理定制写入工作空间（必须在打开小说工作台前：dsh 运行时按窗口惰性初始化）。
 *  新架构：工作空间 .inkmind/ 全量文件即运行时真源——应用启动已完成出厂种子，夹具写入 = 直接覆盖种子副本；
 *  prompts/工具夹具以仓库 defaults/ 为基底仅覆盖被测条目（mock 用例不依赖代理人设，agents 置空）；
 *  目录映射沿用种子副本（defaults/agents/directory-mapping.json 已含 正文/→writer），无需夹具。 */
async function seedProviderConfig() {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [] }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, 'mock'), null, 2), 'utf-8')
  await writeAgentPresetsFixture(agentDir, { base: '测试基座提示词' })
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify(
    await factoryToolBindingsWith({ 'novel-writer': ['read', 'write', 'get_selection'] }),
    null, 2), 'utf-8')
}

async function openWorkspace() {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  if (!(await card.isVisible().catch(() => false))) {
    await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
    await dialog.getByRole('button', { name: '创建' }).click()
    await expect(card).toBeVisible()
  }
  // 小屏环境（CI/VM 视口被 OS 钳到 1280x720）下默认中央位会遮挡编辑区热区（编辑器右键点、
  // 底栏「版本历史」页签），点击死锁；开工作台窗口前把浮窗泊到右下角，保证全用例点击可达（大屏同样安全）。
  // 记忆键按小说隔离（floating-dock.ts dockPosStorageKey）：键后缀为路由 id = 小说目录名（随机 ID），
  // 经记录反查目录取 basename；用展示名 seeding 会落空键、浮窗回默认中央位遮挡热区
  await session.page.evaluate((id: string) => {
    localStorage.setItem(`inkmind-floating-assistant-pos:${id}`, JSON.stringify({ x: window.innerWidth - 448, y: window.innerHeight - 608 }))
  }, basename(novelDir(session, novelName)))
  const opened = session.app.waitForEvent('window').catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows()[session.app.windows().length - 1]
  // 兜底路径校验：回退窗口不能是主页列表窗口，否则说明工作台窗口未打开
  if (workspace === session.page) throw new Error('工作台窗口未打开：waitForEvent 未触发且回退窗口为主页')
  // 无需在此显式挂接 console/pageerror 审计：launchElectronSession 已在 helper 侧以
  // `app.on('window', attachConsoleAudit)`（electron-session.ts:111）对每个新建窗口
  // （含本工作台窗口，事件早于此行）自动挂接同一采集数组；重复挂接会使每条错误被 push 两次。
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
  // 右侧 AI 面板默认打开；本套测试聚焦悬浮窗闭环，先关闭右侧面板让浮窗独占对话面。
  const panelClose = workspace.locator('.workspace-panel').getByTitle('收起面板')
  if (await workspace.locator('.workspace-panel.open').count() > 0) {
    await panelClose.click()
    await expect(workspace.locator('.workspace-panel.open')).toHaveCount(0)
  }
}

/** 正文目录新建章节并打开标签页，预置内容落盘后等待编辑器就绪 */
async function prepareChapter(fileName: string, content: string): Promise<void> {
  const chapterPath = join(novelDir(session, novelName), '正文', `${fileName}.txt`)
  await mkdir(join(novelDir(session, novelName), '正文'), { recursive: true })
  await writeFile(chapterPath, content, 'utf-8')
  const sidebar = workspace.locator('.workspace-sidebar')
  // 外部写入与监听器存在竞态：显式刷新文件树，确保新文件出现在树中
  await sidebar.getByTitle('刷新').click()
  const bodyDir = sidebar.locator('.file-tree-node.is-directory').filter({ hasText: '正文' }).first()
  if (!((await bodyDir.getAttribute('class')) ?? '').includes('is-expanded')) await bodyDir.click()
  await sidebar.locator('.file-tree-name', { hasText: fileName }).first().click()
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toBeVisible({ timeout: 10_000 })
  // 路径横幅已移除：以活动标签名（基文件名）锚定打开的文件
  await expect(workspace.locator('.file-tab.active')).toContainText(`${fileName}.txt`, { timeout: 5_000 })
  // 等待编辑器内容就绪（可观察状态，替代固定延时）
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText(content.slice(0, 8), { timeout: 10_000 })
}

/**
 * 鼠标选中编辑器里含 needle 的那一整行（按文本定位而非行号：合规正文含标题行与空行，
 * 行号随夹具形态漂移，文本是稳定的语义锚点）。
 */
async function selectLineWithText(needle: string) {
  const line = workspace.locator('.canvas-codemirror .cm-content .cm-line').filter({ hasText: needle }).first()
  await expect(line).toBeVisible({ timeout: 10_000 })
  const box = await line.boundingBox()
  if (!box) throw new Error(`无法定位含「${needle}」的行`)
  await workspace.mouse.click(box.x + 4, box.y + box.height / 2)
  await workspace.keyboard.down('Shift')
  await workspace.keyboard.press('End')
  await workspace.keyboard.up('Shift')
}

/** 章节文件绝对路径（惰性求值：session 在 beforeAll 才就绪，不能在模块加载期求值）；
 *  统一 A2/B1/B2/C1/C2 的路径拼接口径，字面量变更只改此处 */
const chapterFile = () => join(novelDir(session, novelName), '正文', '0001.txt')
/** 第二章文件（G 组用：与 0001 分开，避免选区/改写记录互相污染） */
const chapterFile2 = () => join(novelDir(session, novelName), '正文', '0002.txt')

/** 合规正文夹具（shared/body-format 的装配形态：标题行 + 唯一空行 + 每段两个全角空格 + 尾随换行）。
 *  段首标签（第一段/第二段/第三段）让断言能逐段点名，不依赖行号。 */
const INITIAL_CONTENT = [
  '第1章 夜行',
  '',
  '　　第一段：夜色像墨汁一样浸透了整条街道。',
  '　　第二段：他独自走在回家的路上，心里想着白天发生的事情。',
  '　　第三段：风轻轻吹过，带来了远处桂花的香气。',
  '',
].join('\n')

/** 第二段正文（不含缩进）：选区断言与磁盘断言都用它，避免把缩进写进期望值 */
const SECOND_PARAGRAPH = '第二段：他独自走在回家的路上，心里想着白天发生的事情。'
/** mock 的固定替换文本：与 mockReply 同源，断言端引用同一常量 */
const POLISHED_PARAGRAPH = '【润色】他缓步踏上归途，白日的种种在心头翻涌。'

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  session = await launchElectronSession('floating-loop')
  await seedProviderConfig()
  await openWorkspace()
})

test.afterAll(async () => {
  try {
    // 主进程日志留痕（排障用，与 dsh-stack 同口径）：teardown 删除临时工作空间前拷出 logs/
    if (session) {
      const logDir = join(session.workspaceRoot, 'logs')
      const files = await readdir(logDir).catch(() => [] as string[])
      for (const f of files) {
        await writeFile(join(e2eResultsRoot, `floating-main-${f}`), await readFile(join(logDir, f), 'utf8')).catch(() => undefined)
      }
    }
    // beforeAll 若在 launchElectronSession 阶段失败，session 为 undefined，跳过关闭避免二次抛错
    if (session) await closeElectronSession(session)
  } finally {
    // 无论会话关闭成败都释放 mock 服务端口，避免泄漏占用殃及后续运行
    if (mockServer) await new Promise<void>(resolve => { mockServer.close(() => resolve()) })
  }
})

// ── A. 悬浮窗基础交互 ─────────────────────────────────────────────
test('A1: 悬浮窗开关、空状态与输入禁用', async () => {
  await expect(workspace.locator('.floating-assistant')).toBeHidden()
  await workspace.getByTitle('写作助手（绑定当前文件）').click()
  const dock = workspace.locator('.floating-assistant')
  await expect(dock).toBeVisible()
  await expect(dock.locator('.dock-empty')).toContainText('选中正文')
  await expect(dock.locator('.dock-input textarea')).toBeDisabled()
  await expect(workspace.getByTitle('写作助手（绑定当前文件）')).toHaveClass(/active/)
  await workspace.getByTitle('写作助手（绑定当前文件）').click()
  await expect(dock).toBeHidden()
})

test('A2: 打开正文文件后悬浮窗自动绑定写作代理', async () => {
  await workspace.getByTitle('写作助手（绑定当前文件）').click()
  await prepareChapter('0001', INITIAL_CONTENT)
  const dock = workspace.locator('.floating-assistant')
  await expect(dock.locator('.bound-file')).toContainText('0001.txt')
  await expect(dock.locator('.bound-agent')).toContainText(AGENT['novel-writer'])
  await expect(dock.locator('.dock-input textarea')).toBeEnabled()
})

// ── B. 选区改写闭环 ─────────────────────────────────────────────
test('B1: 选中文本 → 浮窗选区卡片（选区栏被抑制）→ 快捷按钮 → 直写落盘仅选中段被替换', async () => {
  await selectLineWithText('第二段')
  const dock = workspace.locator('.floating-assistant')
  await expect(dock.locator('.dock-selection')).toBeVisible({ timeout: 5_000 })
  await expect(dock.locator('.selection-text')).toContainText('第二段')
  await expect(dock.locator('.selection-meta')).toContainText('字')
  // 浮窗打开时选区悬浮栏被抑制，避免重复入口
  await expect(workspace.locator('.selection-ai-bar')).toHaveCount(0)

  const diskBefore = await readFile(chapterFile(), 'utf-8')
  await dock.locator('.selection-btn', { hasText: '润色' }).first().click()

  // 直写落地：整条链路（选区组装 → dsh 会话装配 → write 工具调用 → 版本快照）走完即落盘，
  // 系统繁忙时 30s 会在链路正常推进中先到期，放宽到 60s
  await expect.poll(async () => readFile(chapterFile(), 'utf-8'), { timeout: 60_000 })
    .not.toBe(diskBefore)
  const disk = await readFile(chapterFile(), 'utf-8')
  // 选区拼接语义：仅第二段被替换，首尾段保持原样（模型只被要求输出替换片段）
  expect(disk).toContain('　　第一段：夜色像墨汁一样浸透了整条街道。')
  expect(disk).toContain('　　第三段：风轻轻吹过，带来了远处桂花的香气。')
  expect(disk).toContain(POLISHED_PARAGRAPH)
  expect(disk).not.toContain(SECOND_PARAGRAPH)
  // 合规正文经装配器后仍是合规形态（标题行 + 唯一空行 + 每段两个全角空格）
  expect(disk.startsWith('第1章 夜行\n\n')).toBe(true)
  expect(disk.endsWith('\n')).toBe(true)

  // 编辑器与磁盘同步
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText(POLISHED_PARAGRAPH)
  // 直写车道唯一：既无待确认提案面，也无分屏审阅面（两者已随审阅提案车道整体退役）
  await expect(workspace.locator('.diff-review')).toHaveCount(0)
  await expect(dock.locator('.pending-changes')).toHaveCount(0)
  // 浮窗消息出现写入文件行（直写回执）
  const changeItem = dock.locator('.file-change-item').first()
  await expect(changeItem).toBeVisible({ timeout: 10_000 })
  await expect(changeItem.locator('.file-change-path')).toHaveAttribute('title', '正文/0001.txt')
})

test('B2: 版本历史恢复该次写入回原文，再次恢复回改写内容', async () => {
  const dock = workspace.locator('.floating-assistant')
  const changeItem = dock.locator('.file-change-item').first()
  await expect(changeItem).toBeVisible({ timeout: 10_000 })
  await expect(changeItem.getByRole('button', { name: '恢复此版本' })).toBeVisible()

  const dialog = workspace.locator('.n-dialog').filter({ hasText: '恢复历史版本' })
  await changeItem.getByRole('button', { name: '恢复此版本' }).click()
  await dialog.getByRole('button', { name: '恢复', exact: true }).click()
  // 对话框退场遮罩会吞掉后续编辑器点击：等待完全卸载再进入下一步
  await expect(dialog).toBeHidden()
  // 恢复该次写入前的原文（快照 beforeContent）
  await expect.poll(async () => readFile(chapterFile(), 'utf-8'), { timeout: 10_000 }).toContain(SECOND_PARAGRAPH)
  // 回滚写入以回滚操作条目（data-operation=rollback）追加到同一条消息；再次恢复即回到 AI 写入内容
  const rollbackItem = dock.locator('.file-change-item[data-operation="rollback"]').first()
  await expect(rollbackItem).toBeVisible({ timeout: 10_000 })
  // 编辑器同步
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText(SECOND_PARAGRAPH)
  await rollbackItem.getByRole('button', { name: '恢复此版本' }).click()
  await dialog.getByRole('button', { name: '恢复', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(async () => readFile(chapterFile(), 'utf-8'), { timeout: 10_000 }).toContain(POLISHED_PARAGRAPH)
  // 编辑器与磁盘同步（下游用例以编辑器偏移构造选区，编辑器未同步时选区范围与磁盘不符，
  // 主进程按「选区范围无效」拒收，表现为与本用例无关的偶发失败）
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText(POLISHED_PARAGRAPH)
})

// ── D. 停止按钮 ─────────────────────────────────────────────────
test('D1: 浮窗流式中停止按钮替换发送按钮，中止后复位且磁盘不变', async () => {
  const dock = workspace.locator('.floating-assistant')
  // 前序用例可能残留选区：先经「清除」按钮清掉（同时覆盖清除交互）
  if (await dock.locator('.dock-selection').isVisible().catch(() => false)) {
    await dock.locator('.selection-btn', { hasText: '清除' }).click()
  }
  await expect(dock.locator('.dock-selection')).toBeHidden()
  await selectLineWithText('第三段')
  await expect(dock.locator('.dock-selection')).toBeVisible({ timeout: 5_000 })
  const diskBefore = await readFile(chapterFile(), 'utf-8')
  // 慢速标记使 mock 长流式输出，保证停止按钮有可点击窗口；
  // 有选区时输入框发送自动携带 rewrite + selectedText（选区改写路径）
  await dock.locator('.dock-input textarea').fill('慢速改写测试：请重写选中内容')
  await dock.locator('.dock-input .n-button--primary-type').click()

  // 流式中：停止按钮（info 型）替换发送按钮
  await expect(dock.locator('.dock-input .n-button--info-type')).toBeVisible({ timeout: 10_000 })
  await dock.locator('.dock-input .n-button--info-type').click()

  // 中止后：发送按钮恢复、输入可用
  await expect(dock.locator('.dock-input .n-button--primary-type')).toBeVisible({ timeout: 10_000 })
  await expect(dock.locator('.dock-input textarea')).toBeEnabled()
  // 中止的任务不落盘（discardTask 清理为同步路径，1s 观察窗口足够）
  await workspace.waitForTimeout(1_000)
  expect(await readFile(chapterFile(), 'utf-8')).toBe(diskBefore)
  expect(diskBefore).toContain('第三段：风轻轻吹过，带来了远处桂花的香气。')
})

// ── C. 右键文章重写闭环 ─────────────────────────────────────────
test('C1: 文件树右键 → 文章重写设置 → 提交 → 浮窗登记 → 直写落盘', async () => {
  // 外部写入与文件监听存在竞态：与其它用例共用 prepareChapter（显式刷新树 + 展开正文目录 + 等内容就绪），
  // 否则右键目标可能在树刷新前被定位、刷新后菜单随节点重渲染一起消失
  await prepareChapter('0001', INITIAL_CONTENT)
  const sidebar = workspace.locator('.workspace-sidebar')
  const chapterNode = sidebar.locator('.file-tree-node').filter({ hasText: '0001' }).first()
  await expect(chapterNode).toBeVisible({ timeout: 10_000 })

  await chapterNode.click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '文章重写…' }).click()

  // 设置对话框：四组选项卡片全部渲染
  const dialog = workspace.getByRole('dialog', { name: '文章重写设置' })
  await expect(dialog).toBeVisible()
  for (const legend of ['风格', '视角', '时态', '长度控制']) {
    await expect(dialog.locator('.rewrite-legend', { hasText: legend })).toBeVisible()
  }
  // 「华丽」选中态切换 + 「自定义」长度出现百分比滑杆
  await dialog.locator('.rewrite-card', { hasText: '华丽' }).click()
  await expect(dialog.locator('.rewrite-card', { hasText: '华丽' })).toHaveClass(/active/)
  await dialog.locator('.rewrite-card', { hasText: '自定义' }).click()
  await expect(dialog.locator('.rewrite-slider-area')).toBeVisible()
  await expect(dialog.locator('.rewrite-slider-label')).toContainText('%')

  await dialog.getByRole('button', { name: '开始重写' }).click()
  await expect(dialog).toBeHidden()

  // 提交后浮窗登记任务；不在此断言浮窗可见——mock 响应极快时直写回执与终态先于断言到达，
  // 摘要断言统一放在落盘之后
  const dock = workspace.locator('.floating-assistant')

  // 整篇替换：模型输出经正文装配器落盘（首行升为标题行、第 2 行唯一空行、尾随换行）
  const chapterPath = chapterFile()
  await expect.poll(async () => readFile(chapterPath, 'utf-8'), { timeout: 60_000 })
    .toBe('第1章 【文章重写】整篇内容已被重写，风格统一、节奏更稳。\n\n')
  // 审阅提案面已整体退役：直写落地后不留任何待确认面
  await expect(workspace.locator('.diff-review')).toHaveCount(0)
  // 浮窗恢复：断言重写指令摘要（用户消息气泡，发送时即登记）
  await expect(dock).toBeVisible({ timeout: 5_000 })
  await expect(dock.locator('.dock-messages')).toContainText('请重写以下文章', { timeout: 10_000 })
  await expect(dock.locator('.dock-messages')).toContainText('风格：华丽优美')
  await expect(dock.locator('.dock-messages')).toContainText('长度调整为')
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText('【文章重写】')
})

test('C2: 编辑器右键「文章重写…」入口可用，取消关闭对话框', async () => {
  const chapterPath = chapterFile()
  await writeFile(chapterPath, INITIAL_CONTENT, 'utf-8')
  if (!(await workspace.locator('.file-tab').filter({ hasText: '0001' }).count())) {
    await workspace.locator('.workspace-sidebar').locator('.file-tree-name', { hasText: '0001' }).first().click()
    // 路径横幅已移除：以活动标签名（基文件名）锚定打开的文件
    await expect(workspace.locator('.file-tab.active')).toContainText('0001.txt', { timeout: 5_000 })
  }
  await workspace.locator('.canvas-codemirror .cm-content').click({ button: 'right' })
  const menu = workspace.locator('.editor-context-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '文章重写…' }).click()
  const dialog = workspace.getByRole('dialog', { name: '文章重写设置' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
})

test('E1: 深度思考卡严格按执行顺序渲染在正文之前', async () => {
  const dock = workspace.locator('.floating-assistant')
  await expect(dock).toBeVisible()
  // 前序用例可能残留选区：残留会使 send 自动附带 selectedText 走 rewrite 路径，
  // mock 命中选区分支返回「【润色】…」而非含深度思考的回复（与 D1 同款守卫，使用例自包含）
  if (await dock.locator('.dock-selection').isVisible().catch(() => false)) {
    await dock.locator('.selection-btn', { hasText: '清除' }).click()
  }
  await dock.locator('.dock-input textarea').fill('顺序验证：请回答')
  await dock.locator('.dock-input .n-button--primary-type').click()
  const assistant = dock.locator('.message-item').last()
  await expect(assistant.locator('.message-content', { hasText: '正式回答内容' })).toBeVisible({ timeout: 10_000 })
  // Harness 默认标准模式：整轮收口后过程组才折叠到顶部「已完成」控件并默认收起；
  // 先等收口控件出现（确保 streaming 已结束），再展开整轮与过程组后校验思考行
  await expect(assistant.locator('.turn-process')).toBeVisible({ timeout: 10_000 })
  await expandChatProcess(assistant)
  await expect(assistant.locator('.reasoning-row')).toBeVisible({ timeout: 10_000 })
  // DOM 顺序断言：思考卡必须位于其后的正文段之前（执行顺序渲染合同）
  const order = await assistant.evaluate(el => {
    const think = el.querySelector('.reasoning-row')
    const text = [...el.querySelectorAll('.message-content')].find(n => n.textContent?.includes('正式回答内容'))
    if (!think || !text) return 'missing'
    return (think.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING) ? 'think-first' : 'text-first'
  })
  expect(order).toBe('think-first')
})

test('C3: 清空当前文件对话需确认后消息列表清空', async () => {
  const dock = workspace.locator('.floating-assistant')
  await expect(dock).toBeVisible()
  expect(await dock.locator('.message-item').count()).toBeGreaterThan(0)
  await dock.getByTitle('清空当前文件对话').click()
  // 破坏性操作二次确认（与 EditorLayout 新建会话同口径）：确认前消息不得被清空
  const dialog = workspace.locator('.n-dialog').filter({ hasText: '清空对话' })
  await expect(dialog).toBeVisible()
  await expect(dock.locator('.message-item').first()).toBeVisible()
  await dialog.getByRole('button', { name: '清空' }).click()
  await expect(dock.locator('.message-item')).toHaveCount(0)
})

// ── G. 选区快捷动作：全自动开窗开跑 + 每轮全新会话（0.9.2 悬浮窗交互优化） ─────────
test('G1: 选中正文 → 选区栏点「润色」→ 悬浮窗自动打开、提示词自动提交并开跑（直写落盘）', async () => {
  const dock = workspace.locator('.floating-assistant')
  // 前提：浮窗关闭——选区栏是推式入口，只在浮窗未打开时出现（浮窗开着时改用浮窗内的选区卡片）
  if (await dock.isVisible().catch(() => false)) {
    await workspace.getByTitle('写作助手（绑定当前文件）').click()
    await expect(dock).toBeHidden()
  }
  await prepareChapter('0002', INITIAL_CONTENT)
  await selectLineWithText('第一段')

  // 选区栏出现（推式入口）
  const bar = workspace.locator('.selection-ai-bar')
  await expect(bar).toBeVisible({ timeout: 10_000 })
  await bar.getByRole('button', { name: '润色', exact: true }).click()

  // 全自动：浮窗自己开起来，提示词已提交、对话已开跑（用户不必再点发送）
  await expect(dock).toBeVisible({ timeout: 10_000 })
  await expect(dock.locator('.dock-messages')).toContainText('get_selection', { timeout: 20_000 })

  // 直写落盘：仅选中段被替换，其余段落保持原样
  await expect.poll(async () => readFile(chapterFile2(), 'utf-8'), { timeout: 60_000 })
    .toContain(POLISHED_PARAGRAPH)
  const disk = await readFile(chapterFile2(), 'utf-8')
  expect(disk).not.toContain('第一段：夜色像墨汁一样浸透了整条街道。')
  expect(disk).toContain('第二段：他独自走在回家的路上，心里想着白天发生的事情。')
  expect(disk).toContain('第三段：风轻轻吹过，带来了远处桂花的香气。')
})

test('G2: 换一段再优化 → 悬浮窗只剩本轮对话与状态（上一轮记录与状态不残留）', async () => {
  const dock = workspace.locator('.floating-assistant')
  await expect(dock).toBeVisible({ timeout: 10_000 })
  // 上一轮（G1）留下了一整轮对话与一条文件变更卡
  await expect(dock.locator('.message-item')).toHaveCount(2, { timeout: 20_000 })
  await expect(dock.locator('.file-change-item')).toHaveCount(1, { timeout: 20_000 })

  // 浮窗已开着：选区栏被抑制，改用浮窗内的选区卡片（拉式入口）
  await selectLineWithText('第二段')
  await expect(dock.locator('.dock-selection')).toBeVisible({ timeout: 10_000 })
  // 选区事实只在本轮选区卡片里展示（提示词零变量，不再把原文拼进用户气泡）
  await expect(dock.locator('.dock-selection')).toContainText('第二段：他独自走在回家的路上，心里想着白天发生的事情。')
  await dock.locator('.selection-btn', { hasText: '润色' }).first().click()

  // 新一轮 = 全新会话：上一轮的对话记录不残留（本轮两条：用户气泡 + 助手气泡）
  await expect(dock.locator('.message-item')).toHaveCount(2, { timeout: 20_000 })
  await expect(dock.locator('.dock-messages')).not.toContainText('第一段：夜色像墨汁一样浸透了整条街道。')
  await expect(dock.locator('.dock-messages')).toContainText('get_selection')

  // 本轮直写落盘：第二段被替换（第一段的上一轮改写内容保留，说明磁盘按选区逐段改写）
  await expect.poll(async () => readFile(chapterFile2(), 'utf-8'), { timeout: 60_000 })
    .not.toContain(SECOND_PARAGRAPH)
  const disk = await readFile(chapterFile2(), 'utf-8')
  expect(disk).toContain(POLISHED_PARAGRAPH)
  expect(disk).toContain('第三段：风轻轻吹过，带来了远处桂花的香气。')
  // 状态展示同样只留本轮：文件变更卡从 2 条（上一轮 + 本轮）回到 1 条
  await expect(dock.locator('.file-change-item')).toHaveCount(1, { timeout: 20_000 })
})

test('G3: 任务运行中关闭再打开浮窗 → 进度可见（在途对话不被清空）', async () => {
  const dock = workspace.locator('.floating-assistant')
  // 自包含：浮窗未开则先开（用例不依赖前序用例的窗口状态）
  if (!(await dock.isVisible().catch(() => false))) {
    await workspace.getByTestId('floating-assistant-btn').click()
    await expect(dock).toBeVisible({ timeout: 10_000 })
  }
  // 残留选区会让发送自动走改写路径：先清掉，保证这一轮是普通对话
  if (await dock.locator('.dock-selection').isVisible().catch(() => false)) {
    await dock.locator('.selection-btn', { hasText: '清除' }).click()
  }
  await dock.locator('.dock-input textarea').fill('慢速长窗：进度可见性检查')
  await dock.locator('.dock-input .n-button--primary-type').click()
  await expect(dock.locator('.dock-input .n-button--info-type')).toBeVisible({ timeout: 10_000 })

  // 关闭浮窗：任务继续在后台跑
  await dock.getByTitle('关闭').click()
  await expect(dock).toBeHidden()

  // 重新打开：在途任务必须看得见（对话与停止入口都不该被清空）
  // 顶栏按钮的 title 随运行态变化（「写作助手任务运行中，点击查看或中止」），用 testid 定位
  await workspace.getByTestId('floating-assistant-btn').click()
  await expect(dock).toBeVisible({ timeout: 10_000 })
  await expect(dock.locator('.message-item').first()).toBeVisible({ timeout: 10_000 })
  await expect(dock.locator('.dock-input .n-button--info-type')).toBeVisible({ timeout: 10_000 })

  // 收尾：中止在途任务，避免影响后续用例
  await dock.locator('.dock-input .n-button--info-type').click()
  await expect(dock.locator('.dock-input .n-button--primary-type')).toBeVisible({ timeout: 10_000 })
})

// ── F. 0.9.0 交互面与会话模型（消息操作/排队不做；每次打开都是新会话） ──────────
test('F1: 悬浮窗不提供任何消息操作入口（回退/编辑/重新生成/分支均不落在悬浮窗）', async () => {
  const dock = workspace.locator('.floating-assistant')
  if (!(await dock.isVisible().catch(() => false))) {
    await workspace.getByTitle('写作助手（绑定当前文件）').click()
    await expect(dock).toBeVisible({ timeout: 10_000 })
  }
  // 残留选区会让发送自动走改写路径：先清掉，保证这一轮是普通对话
  if (await dock.locator('.dock-selection').isVisible().catch(() => false)) {
    await dock.locator('.selection-btn', { hasText: '清除' }).click()
  }
  await dock.locator('.dock-input textarea').fill('交互面检查')
  await dock.locator('.dock-input .n-button--primary-type').click()
  await expect(dock.locator('.message-item').last()).toContainText('这是 mock 模型的普通回复。', { timeout: 20_000 })
  // 无任何消息操作入口（回退/编辑/重新生成/分支均不落在悬浮窗）、无排队坞、无待插入徽标
  await expect(dock.locator('[data-testid="rewind-before-btn"]')).toHaveCount(0)
  await expect(dock.locator('[data-testid="branch-btn"]')).toHaveCount(0)
  await expect(dock.locator('[data-testid="edit-msg-btn"]')).toHaveCount(0)
  await expect(dock.locator('[data-testid="regenerate-btn"]')).toHaveCount(0)
  await expect(dock.locator('.pending-dock')).toHaveCount(0)
  await expect(dock.locator('.pending-hint')).toHaveCount(0)
})

test('F2: 悬浮窗每次打开都是新会话（关闭重开对话为空，不保留历史）', async () => {
  const dock = workspace.locator('.floating-assistant')
  if (!(await dock.isVisible().catch(() => false))) {
    await workspace.getByTitle('写作助手（绑定当前文件）').click()
    await expect(dock).toBeVisible({ timeout: 10_000 })
  }
  // F1 已留下一轮对话：重开必须是全新会话（不考虑历史记录）
  await expect(dock.locator('.message-item').first()).toBeVisible({ timeout: 10_000 })
  await workspace.getByTitle('写作助手（绑定当前文件）').click()
  await expect(dock).toBeHidden()
  await workspace.getByTitle('写作助手（绑定当前文件）').click()
  await expect(dock).toBeVisible({ timeout: 10_000 })
  await expect(dock.locator('.message-item')).toHaveCount(0)
})