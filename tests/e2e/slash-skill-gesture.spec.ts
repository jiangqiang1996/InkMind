/**
 * 斜杠技能（/技能名 参数）三个输入面的模型可见面 E2E —— 官方 dsh-tool-skill 手势注入契约。
 *
 * 本组钉的是一个真实缺陷的完整链路：
 * 「渲染层把 `/技能名 参数` 剥成裸参数再发给主进程 → 官方 dsh-tool-skill 的手势监听器
 * 扫不到用户消息里的 `/name` token → 技能正文从不注入当轮 → 模型把裸参数当普通请求处理，
 * 用户观感即『敲了技能却像没敲』」。
 *
 * 关键手法：**捕获 mock 供应商实际收到的请求体**，断言 `<skill_content name="...">` 块
 * （官方 renderSkillContent 的规范形态）作为 user 角色帧出现在本轮请求里。
 * 单元层只能验文本透传，验不出官方监听器是否真的据此注入——那一步只有真实 dsh 运行时 +
 * 真实请求体可观测。
 *
 * 覆盖面：右侧对话面板 / 悬浮写作助手 / 列表页全局助手三个输入面各自独立验一遍，
 * 外加「未绑定技能不注入」的反向闸门。
 *
 * 全程离线：回环 mock 对话供应商，模型只回一句文本不发 tool_calls（本题只验模型可见面）。
 */
import { test, expect, type Page } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { encryptApiKey } from './helpers/safe-storage-cipher'
import { novelDir } from './helpers/workspace'
import { dismissAgentSwitchConfirm } from './helpers/agent-switch-confirm'
import { factoryToolBindingsWith, readFactoryJson } from './fixtures/factory-json'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'
import { writeAgentPresetsFixture } from './helpers/agent-presets'
let AGENT: FactoryAgentLabels

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let session: ElectronSession
let workspace: Page
let mockServer: http.Server | null = null
let mockPort = 0

const novelName = '斜杠技能手势验证'
const MOCK_KEY = 'sk-mock-slash-skill-e2e'

/** 本组验证的技能（出厂包，写作代理默认绑定，id 为官方手势文法可识别的 kebab-case） */
const TARGET_SKILL = 'de-ai-flavor'
/** 写作代理未绑定的技能（封面提示词）：反向闸门样本——手势照发，注册表侧查不到即不注入 */
const UNBOUND_SKILL = 'build-cover'

/** 每次 chat/completions 请求的完整 messages 帧（按到达顺序），skill_content 断言的唯一观测面 */
const requestMessages: Array<Array<{ role: string; content?: unknown }>> = []

/** dsh 用户消息 content 为文本块数组（非纯字符串），统一抽取文本 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(block => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : ''))
      .join('')
  }
  return ''
}

/** 本轮请求里全部 user 帧文本拼接（官方注入是 user 角色帧，与目录 system-reminder 同族） */
function userTextsOf(messages: Array<{ role: string; content?: unknown }>): string {
  return messages.filter(m => m.role === 'user').map(m => contentText(m.content)).join('\n')
}

/** 出厂技能包 SKILL.md 的 frontmatter 标量行（展示名等元数据；与仓库 frontmatter 解析器同形态） */
function readFactoryFrontmatter(skillId: string): Record<string, string> {
  const text = readFileSync(join(process.cwd(), 'defaults', 'skills', skillId, 'SKILL.md'), 'utf-8')
  const fields: Record<string, string> = {}
  for (const line of text.replace(/^---\r?\n/, '').split(/\r?\n---/)[0].split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z0-9]*):\s*(.+)$/.exec(line)
    if (match) fields[match[1]] = match[2].trim()
  }
  return fields
}

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    res.on('error', () => { /* 客户端断开 */ })
    const chunks: Buffer[] = []
    req.on('data', chunk => { chunks.push(chunk as Buffer) })
    req.on('error', () => { /* 客户端断开 */ })
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf-8')
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'test', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        let parsed: { model?: string; messages?: Array<{ role: string; content?: unknown }> } = {}
        try { parsed = JSON.parse(body) } catch { /* 保持默认 */ }
        requestMessages.push(parsed.messages ?? [])
        const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: parsed.model ?? 'test' }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const sse = (delta: Record<string, unknown>, finish: string | null) =>
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        sse({ role: 'assistant', content: '' }, null)
        sse({ content: '已收到。' }, null)
        sse({}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
    })
  })
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server))
  return promise
}

/** mock 供应商 + 代理权限写入工作空间（须在打开小说工作台前：dsh 运行时按窗口惰性初始化）。
 *  技能绑定沿用应用启动已写入的出厂种子副本，写作代理默认已绑 de-ai-flavor、未绑 build-cover */
async function seedProviderConfig(cipher: string): Promise<void> {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [] }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify({ mock: cipher }, null, 2), 'utf-8')
  await writeAgentPresetsFixture(agentDir, { base: '斜杠技能手势验证基座提示词' })
  const factory = await readFactoryJson<{ agents: { skillToolNames: string[] } }>('constants.json')
  // 工具绑定：writer 用出厂绑定 + skill 工具，一棵都不裁。技能声明的 requiredTools
  // 缺一件就整体停用（§3.6），把 writer 裁成 read/write 会让 de-ai-flavor
  // （missing=chapter_patch,inspect_body）对 writer 停用，反向闸门与对照同时失效。
  const baseBindings = await readFactoryJson<{ bindings: Record<string, string[]> }>('agents/tool-bindings.json')
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify(
    await factoryToolBindingsWith({ 'novel-writer': [...new Set([...baseBindings.bindings['novel-writer'], ...factory.agents.skillToolNames])] }),
    null, 2), 'utf-8')
  // 技能绑定同样显式落出厂副本：writer 默认已绑 de-ai-flavor、未绑 build-cover，
  // 这是本组「同一代理下绑定技能注入 / 未绑定技能不注入」两条断言的前提。
  // 只写工具绑定不写技能绑定时，若工作空间 seed 的绑定表未覆盖 writer，反向闸门会恒真。
  await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify(
    await readFactoryJson<{ bindings: Record<string, string[]> }>('agents/skill-bindings.json'),
    null, 2), 'utf-8')
}

async function openWorkspace(): Promise<void> {
  await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
  const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
  await dialog.getByRole('button', { name: '创建' }).click()
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  await expect(card).toBeVisible({ timeout: 20_000 })
  // 浮窗预泊右下角（同 floating-assistant-loop 口径）：小屏下默认中央位会遮挡编辑区热区
  await session.page.evaluate((id: string) => {
    localStorage.setItem(`inkmind-floating-assistant-pos:${id}`, JSON.stringify({ x: window.innerWidth - 448, y: window.innerHeight - 608 }))
  }, basename(novelDir(session, novelName)))
  const opened = session.app.waitForEvent('window').catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows().at(-1)!
  if (workspace === session.page) throw new Error('工作台窗口未打开')
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 }, { exact: false })
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
  await workspace.waitForFunction(
    () => document.querySelector('.agent-select')?.textContent?.includes('小说通用代理'),
    { timeout: 20_000 },
  )
}

/** 打开代理下拉并选择指定代理（n-select 焦点残留 + 虚拟滚动两个坑，同 real-chat-panel 口径） */
async function selectAgent(label: string): Promise<void> {
  const select = workspace.locator('.workspace-panel.open .agent-select')
  const option = workspace.locator('.n-base-select-option').filter({ hasText: label }).first()
  for (let attempt = 0; attempt < 3; attempt++) {
    await select.click()
    await workspace.waitForTimeout(300)
    await workspace.evaluate(() => {
      const el = document.querySelector('.n-base-select-menu .v-vl') as HTMLElement | null
      if (el) el.scrollTop = 0
    })
    await workspace.waitForTimeout(120)
    for (let step = 0; step < 16; step++) {
      if (await option.isVisible().catch(() => false)) break
      const scrolled = await workspace.evaluate(() => {
        const menu = document.querySelector('.n-base-select-menu')
        if (!menu) return false
        const el = (menu.querySelector('.v-vl') ?? menu) as HTMLElement
        if (el.scrollHeight <= el.clientHeight) return false
        const before = el.scrollTop
        el.scrollBy(0, 100)
        return el.scrollTop !== before
      })
      if (!scrolled) break
    }
    if (await option.isVisible().catch(() => false)) {
      // 虚拟滚动菜单在点击瞬间重渲染（元素 detach）：点击失败则整轮重来
      if (await option.click({ timeout: 5_000 }).then(() => true).catch(() => false)) {
        // 切换代理二次确认（有历史时弹框）：确认后等下拉文案落到目标代理
        await dismissAgentSwitchConfirm(workspace)
        await expect(select).toContainText(label, { timeout: 10_000 })
        return
      }
    }
    await workspace.keyboard.press('Escape')
    await workspace.waitForTimeout(200)
  }
  throw new Error(`代理下拉未找到选项：${label}`)
}

/** 在右侧面板发送一条并等本轮收束（回复气泡出现即已拿到请求体） */
async function sendInPanel(text: string): Promise<void> {
  requestMessages.length = 0
  const panel = workspace.locator('.workspace-panel.open')
  await panel.locator('.chat-textarea textarea').fill(text)
  await panel.locator('.send-btn').click()
  await expect(panel.getByText('已收到。').first()).toBeVisible({ timeout: 60_000 })
  await expect.poll(() => requestMessages.length, { timeout: 20_000, intervals: [200] }).toBeGreaterThan(0)
}

/** 断言面：注入诊断（面板实况 + 收到的请求数 + 末次请求的 user 帧摘要）随失败带出 */
function injectionContext(): string {
  const last = requestMessages.at(-1) ?? []
  return [
    `收到的模型请求数：${requestMessages.length}`,
    `末次请求 user 帧数：${last.filter(m => m.role === 'user').length}`,
    `末次请求 user 帧摘要：${last.filter(m => m.role === 'user').map(m => contentText(m.content).slice(0, 60).replace(/\n+/g, ' | ')).join(' ;; ')}`,
  ].join('\n')
}

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  mkdirSync(e2eResultsRoot, { recursive: true })
  test.setTimeout(300_000)
  // 密文按 userData profile 派生密钥：先建 userData 目录并用它加密，再把同一目录交给待测会话
  const configBase = await mkdtemp(join(tmpdir(), 'inkmind-userdata-slash-e2e-'))
  const cipher = await encryptApiKey(MOCK_KEY, join(configBase, '.inkmind'))
  test.skip(cipher === null, '系统加密存储不可用：无法生成 auth.json 可解密文，本组前置条件缺失')
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  const wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-slash-e2e-ws-'))
  session = await launchElectronSession('slash-skill-gesture', { workspaceRoot: wsRoot }, {}, { reuse: { configBase, workspaceRoot: wsRoot }, viewportExact: false })
  await expect(session.page.locator('.novel-list, .app-header').first()).toBeVisible({ timeout: 30_000 })
  await seedProviderConfig(cipher!)
  await openWorkspace()
})

test.afterAll(async () => {
  try {
    if (session) {
      const logDir = join(session.workspaceRoot, 'logs')
      for (const file of await readdir(logDir).catch(() => [] as string[])) {
        await writeFile(join(e2eResultsRoot, `slash-main-${file}`), await readFile(join(logDir, file), 'utf-8')).catch(() => undefined)
      }
    }
  } catch { /* 留痕失败不影响结论 */ }
  try {
    if (mockServer) await new Promise<void>(resolve => { mockServer!.close(() => resolve()) })
  } catch { /* 关服失败不影响结论 */ }
  if (session) await closeElectronSession(session)
})

test('右侧对话面板：斜杠手势触发官方技能正文注入', async () => {
  await sendInPanel(`/${TARGET_SKILL} 处理第三章`)
  const userText = userTextsOf(requestMessages.at(-1) ?? [])
  const context = injectionContext()
  // ① 用户原话带手势进入请求（产品侧不再剥离命令词）
  expect(userText, `用户消息应保留斜杠手势。${context}`).toContain(`/${TARGET_SKILL}`)
  expect(userText, `参数段应逐字保留。${context}`).toContain('处理第三章')
  // ② 官方手势监听器据此注入规范 <skill_content> 块（这是技能真正生效的证据）
  expect(userText, `模型可见面应含官方技能正文块。${context}`).toContain(`<skill_content name="${TARGET_SKILL}">`)
  expect(userText, `注入块应含技能正文。${context}`).toContain('<skill_instructions>')
  // ③ 资源基目录随注入下发（正文提到的 references/ 有确定基目录可解析）
  expect(userText, `注入块应带技能包基目录。${context}`).toContain('Base directory for this skill')
})

test('右侧对话面板：未绑定技能的手势不注入（注册表按代理绑定门控）', async () => {
  // 通用代理走已安装技能全集豁免，任何手势都能注入——反向闸门必须切到有明确绑定的写作代理
  await selectAgent(AGENT['novel-writer'])
  await sendInPanel(`/${UNBOUND_SKILL} 生成封面提示词`)
  const userText = userTextsOf(requestMessages.at(-1) ?? [])
  const context = injectionContext()
  // 手势照发（用户看得到自己敲的），但写作代理未绑定该技能 → 注册表取不到定义 → 不注入
  expect(userText, `用户消息仍应带手势。${context}`).toContain(`/${UNBOUND_SKILL}`)
  expect(userText, `未绑定技能不应注入正文块。${context}`).not.toContain(`<skill_content name="${UNBOUND_SKILL}">`)
  // 对照：同一代理绑定的技能手势照常注入（证明上一条不是「注入面整体失效」的恒真断言）
  await sendInPanel(`/${TARGET_SKILL} 处理第一章`)
  const boundText = userTextsOf(requestMessages.at(-1) ?? [])
  expect(boundText, `写作代理绑定技能应注入。${injectionContext()}`).toContain(`<skill_content name="${TARGET_SKILL}">`)
  await selectAgent('小说通用代理')
})

test('右侧对话面板：中文展示名输入归一为 id 后同样触发注入', async () => {
  // 官方手势文法只收 kebab-case ASCII token；渲染层负责把展示名改写为 id
  const name = readFactoryFrontmatter(TARGET_SKILL).displayName
  expect(name, '出厂技能应有中文展示名，否则本组不成立').toBeTruthy()
  await sendInPanel(`/${name} 处理第三章`)
  const userText = userTextsOf(requestMessages.at(-1) ?? [])
  const context = injectionContext()
  expect(userText, `归一后应带 id 手势。${context}`).toContain(`/${TARGET_SKILL}`)
  expect(userText, `模型可见面应含官方技能正文块。${context}`).toContain(`<skill_content name="${TARGET_SKILL}">`)
})

test('悬浮写作助手：斜杠手势同样触发官方注入', async () => {
  // 浮窗绑定当前文件 → 写作代理（与右栏不同代理，各自独立验一遍）
  const chapterPath = join(novelDir(session, novelName), '正文', '第一章.txt')
  await mkdir(join(novelDir(session, novelName), '正文'), { recursive: true })
  await writeFile(chapterPath, '夜色像墨汁一样浸透了整条街道。\n', 'utf-8')
  const sidebar = workspace.locator('.workspace-sidebar')
  await sidebar.getByTitle('刷新').click()
  const bodyDir = sidebar.locator('.file-tree-node.is-directory').filter({ hasText: '正文' }).first()
  if (!((await bodyDir.getAttribute('class')) ?? '').includes('is-expanded')) await bodyDir.click()
  await sidebar.locator('.file-tree-name', { hasText: '第一章' }).first().click()
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText('夜色像墨汁', { timeout: 20_000 })

  // 右栏面板与浮窗共用待确认队列：先收起右栏（单队列设计，浮窗打开时被抑制）
  if (await workspace.locator('.workspace-panel.open').count() > 0) {
    await workspace.locator('.workspace-panel').getByTitle('收起面板').click()
    await expect(workspace.locator('.workspace-panel.open')).toHaveCount(0)
  }
  await workspace.getByTitle('写作助手（绑定当前文件）').click()
  const dock = workspace.locator('.floating-assistant')
  await expect(dock.locator('.bound-agent')).toContainText(AGENT['novel-writer'], { timeout: 15_000 })
  await expect(dock.locator('.dock-input textarea')).toBeEnabled({ timeout: 15_000 })

  requestMessages.length = 0
  await dock.locator('.dock-input textarea').fill(`/${TARGET_SKILL} 处理第一章`)
  await dock.getByRole('button', { name: '发送消息' }).click()
  await expect(dock.getByText('已收到。').first()).toBeVisible({ timeout: 60_000 })
  await expect.poll(() => requestMessages.length, { timeout: 20_000, intervals: [200] }).toBeGreaterThan(0)

  const userText = userTextsOf(requestMessages.at(-1) ?? [])
  const context = injectionContext()
  expect(userText, `浮窗手势应进入请求。${context}`).toContain(`/${TARGET_SKILL}`)
  expect(userText, `浮窗模型可见面应含官方技能正文块。${context}`).toContain(`<skill_content name="${TARGET_SKILL}">`)
})

test('列表页全局助手：斜杠手势同样触发官方注入', async () => {
  await session.page.bringToFront()
  const fab = session.page.locator('.ga-fab')
  await expect(fab).toBeVisible({ timeout: 20_000 })
  await fab.click()
  const panel = session.page.locator('.ga-panel')
  await expect(panel).toBeVisible()
  // 全局助手的绑定技能是 import-novel（出厂 skill-bindings.json 的 global 条目）
  const input = panel.locator('.chat-textarea textarea')
  await expect(input).toBeEnabled()
  requestMessages.length = 0
  await input.fill('/import-novel 导入这本稿子')
  await panel.locator('.send-btn').click()
  await expect(panel.getByText('已收到。').first()).toBeVisible({ timeout: 60_000 })
  await expect.poll(() => requestMessages.length, { timeout: 20_000, intervals: [200] }).toBeGreaterThan(0)

  const userText = userTextsOf(requestMessages.at(-1) ?? [])
  const context = injectionContext()
  expect(userText, `全局助手手势应进入请求。${context}`).toContain('/import-novel')
  expect(userText, `全局助手模型可见面应含官方技能正文块。${context}`).toContain('<skill_content name="import-novel">')
})
