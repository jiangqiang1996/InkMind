/**
 * 上下文用量条：会话前模型预览 + 供应商名字展示 端到端验证（本地 mock LLM，确定性断言）。
 *
 * 覆盖链路：
 * 1. 会话前预览：打开工作台即显示当前代理的生效模型（供应商名字 / 模型 id）与最大上下文，占用为 0；
 *    代理未绑定模型时回退全局默认模型（与请求装配同源的 resolveModelReference 口径）。
 * 2. 切换代理：预览按新代理的绑定模型刷新（绑定条目优先于全局默认）。
 * 3. 任务期：context_usage 载荷携带供应商展示名，用量条显示名字而非 provider-<ts> 内部 id。
 * 4. 设置页改名供应商：modelBindings 广播使浮窗预览就地刷新（跨窗口配置同步）。
 */
import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { novelDir } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import http from 'node:http'
import { AddressInfo } from 'node:net'

test.describe.configure({ mode: 'serial' })
test.setTimeout(60_000)

let AGENT: FactoryAgentLabels
let session: ElectronSession
let workspace: Page
let mockServer: http.Server
const novelName = '模型预览用量小说'
let mockPort = 0

const PROVIDER_ID = 'provider-preview'
const GENERAL_MODEL = 'preview-model'
const WRITER_MODEL = 'writer-model'
const GENERAL_WINDOW = 88888
const WRITER_WINDOW = 66666

/** 台账行最小断言形状（与 usage-ledger UsageRecord 对齐的字段子集） */
interface LedgerRow {
  id: string; at: number; feature: string; provider: string; model: string; source: string
  usage: { input: number; output: number; cacheRead: number }
}

/** Node 侧直读会话 userData/usage 台账（独立于主进程 readAll 的信息源） */
async function readLedgerRows(dir: string): Promise<LedgerRow[]> {
  const names = await readdir(dir).catch(() => [] as string[])
  const rows: LedgerRow[] = []
  for (const name of names) {
    if (!/^usage-\d{4}-\d{2}\.jsonl$/.test(name)) continue
    const text = await readFile(join(dir, name), 'utf8').catch(() => '')
    for (const line of text.split(/\r?\n/)) if (line.trim()) rows.push(JSON.parse(line) as LedgerRow)
  }
  return rows
}

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    // 按 Buffer 累积、'end' 时一次性 UTF-8 解码：逐 chunk 字符串拼接会在多字节字符跨 chunk 时产生 U+FFFD
    const chunks: Buffer[] = []
    req.on('data', chunk => { chunks.push(chunk as Buffer) })
    req.on('end', () => {
      res.on('error', () => { /* 客户端中止时忽略写入错误 */ })
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: GENERAL_MODEL, object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: GENERAL_MODEL }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: '这是 mock 模型的普通回复。' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1234, completion_tokens: 56, total_tokens: 1290 } })}\n\n`)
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

/** mock 供应商 + 模型绑定写入工作空间（打开工作台前）：general 无绑定走全局默认，writer 绑定独立模型，
 *  两条解析路径（绑定条目 / 全局回退）都在用例中被断言 */
async function seedProviderConfig() {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{
      id: PROVIDER_ID,
      name: '预览供应商',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      api: 'openai-completions',
      models: [
        { id: GENERAL_MODEL, name: 'Preview Model', contextWindow: GENERAL_WINDOW },
        { id: WRITER_MODEL, name: 'Writer Model', contextWindow: WRITER_WINDOW },
      ],
    }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({
    defaultModelId: `${PROVIDER_ID}:${GENERAL_MODEL}`,
    bindings: [{ agentId: 'novel-writer', agentName: AGENT['novel-writer'], modelId: `${PROVIDER_ID}:${WRITER_MODEL}` }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, PROVIDER_ID)), 'utf-8')
}

async function openWorkspace() {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
  const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(card).toBeVisible()
  // 浮窗泊到右下角，避免小屏环境遮挡编辑区热区（同 floating-assistant-loop 口径）；
  // 记忆键后缀为路由 id = 小说目录名（随机 ID），经记录反查取 basename
  await session.page.evaluate((id: string) => {
    localStorage.setItem(`inkmind-floating-assistant-pos:${id}`, JSON.stringify({ x: window.innerWidth - 448, y: window.innerHeight - 608 }))
  }, basename(novelDir(session, novelName)))
  const opened = session.app.waitForEvent('window').catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows()[session.app.windows().length - 1]
  if (workspace === session.page) throw new Error('工作台窗口未打开：waitForEvent 未触发且回退窗口为主页')
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
  // 右侧 AI 面板默认打开；若被关闭则用快捷键重新打开（同 model-chat-ui 口径）
  if (!await workspace.locator('.workspace-panel.open').count()) {
    await workspace.bringToFront()
    await workspace.locator('.canvas-empty-state').click()
    await workspace.keyboard.press('Control+j')
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible()
}

/** 正文目录新建章节并打开标签页（浮窗绑定写作代理的前提） */
async function prepareChapter(fileName: string, content: string): Promise<void> {
  const chapterPath = join(novelDir(session, novelName), '正文', `${fileName}.txt`)
  await mkdir(join(novelDir(session, novelName), '正文'), { recursive: true })
  await writeFile(chapterPath, content, 'utf-8')
  const sidebar = workspace.locator('.workspace-sidebar')
  await sidebar.getByTitle('刷新').click()
  const bodyDir = sidebar.locator('.file-tree-node.is-directory').filter({ hasText: '正文' }).first()
  if (!((await bodyDir.getAttribute('class')) ?? '').includes('is-expanded')) await bodyDir.click()
  await sidebar.locator('.file-tree-name', { hasText: fileName }).first().click()
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText(content.slice(0, 8), { timeout: 10_000 })
}

/** 右侧面板切换代理：naive-ui n-select 的下拉为虚拟列表，重开时滚动位置停在选中项，
 *  窗口外选项不在 DOM（直接 click 会超时）；先把菜单滚动回顶部再点目标项 */
async function pickAgent(label: string): Promise<void> {
  const panel = workspace.locator('.workspace-panel.open')
  await panel.locator('.agent-select').click()
  const menu = workspace.locator('.n-base-select-menu')
  await expect(menu).toBeVisible()
  await menu.evaluate(element => {
    const scroller = element.querySelector('.n-virtual-list') ?? element
    scroller.scrollTo({ top: 0 })
  })
  await workspace.locator('.n-base-select-option').filter({ hasText: label }).first().click()
}

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  session = await launchElectronSession('model-preview-usage')
  await seedProviderConfig()
  await openWorkspace()
})

test.afterAll(async () => {
  try {
    if (session) await closeElectronSession(session)
  } finally {
    if (mockServer) await new Promise<void>(resolve => { mockServer.close(() => resolve()) })
  }
})

test('会话前用量条显示生效模型预览：供应商名字 + 最大上下文 + 占用 0', async () => {
  const usage = workspace.locator('.workspace-panel.open').locator('.context-usage')
  // 通用代理无绑定条目 → 全局默认模型；标签为供应商名字而非 provider-<ts> id
  await expect(usage.locator('.context-usage-model')).toHaveText(`预览供应商 / ${GENERAL_MODEL}`, { timeout: 15_000 })
  await expect(usage.locator('.context-usage-value')).toContainText(`0 / ${GENERAL_WINDOW.toLocaleString('en-US')}`)
  await expect(usage).toContainText('输入 0')
  await expect(usage).not.toContainText(PROVIDER_ID)
})

test('切换代理后预览按绑定模型刷新，未绑定代理回退全局默认', async () => {
  const panel = workspace.locator('.workspace-panel.open')
  const usage = panel.locator('.context-usage')

  await pickAgent(AGENT['novel-writer'])
  // 写作代理绑定 writer-model：预览整体替换（模型与窗口同步变化，证明切换触发了重新解析）
  await expect(usage.locator('.context-usage-model')).toHaveText(`预览供应商 / ${WRITER_MODEL}`)
  await expect(usage.locator('.context-usage-value')).toContainText(`0 / ${WRITER_WINDOW.toLocaleString('en-US')}`)
  await expect(usage).toContainText('输入 0')

  await pickAgent('小说通用代理')
  // 通用代理无绑定 → 全局默认模型（与最终生效模型同一条解析链）
  await expect(usage.locator('.context-usage-model')).toHaveText(`预览供应商 / ${GENERAL_MODEL}`)
  await expect(usage.locator('.context-usage-value')).toContainText(`0 / ${GENERAL_WINDOW.toLocaleString('en-US')}`)
})

test('任务期用量条显示 context_usage 携带的供应商名字', async () => {
  const panel = workspace.locator('.workspace-panel.open')
  const usage = panel.locator('.context-usage')
  const input = panel.locator('.chat-textarea textarea')
  await expect(input).toBeEnabled()
  await input.fill('请回复一句话')
  await panel.locator('.send-btn').click()
  // mock 回复落进气泡 = 本轮任务完成（context_usage 已随请求装配/用量事件到达）
  await expect(panel.locator('.message-item').last()).toContainText('普通回复', { timeout: 15_000 })

  // 任务快照接管展示源后标签仍为供应商名字：主进程链路（dsh-runtime 注入 → session-manager 转发）任一环节
  // 丢失 providerName 都会让标签回退成 provider-preview 内部 id
  await expect(usage.locator('.context-usage-model')).toHaveText(`预览供应商 / ${GENERAL_MODEL}`)
  await expect(usage).not.toContainText(PROVIDER_ID)
  await expect(usage).not.toContainText('等待模型用量')
})

test('任务用量按 TokenUsage 契约键落台账：mock 上报值全量入账', async () => {
  // 上一用例完成一轮 mock 对话（SSE usage: prompt_tokens 1234 / completion_tokens 56）：
  // recordFinalUsage 须按 inputTokens/outputTokens 契约键聚合入账，钉住「请求数增长、token 列全零」回归
  const ledgerDir = join(session.configDir, 'usage')
  let rows: LedgerRow[] = []
  await expect.poll(async () => {
    rows = await readLedgerRows(ledgerDir)
    return rows.some(r => r.provider === PROVIDER_ID && r.model === GENERAL_MODEL && r.usage.input === 1234 && r.usage.output === 56)
  }, { timeout: 15_000 }).toBe(true)
  const row = rows.find(r => r.provider === PROVIDER_ID && r.model === GENERAL_MODEL)
  expect(row?.feature).toBe('chat')
  expect(row?.source).toBe('provider')
  expect(row?.usage).toEqual({ input: 1234, output: 56, cacheRead: 0 })
})

test('设置页供应商改名经 modelBindings 广播刷新浮窗预览', async () => {
  await prepareChapter('第一章', '第一段：测试内容。\n')
  await workspace.getByTitle('写作助手（绑定当前文件）').click()
  const dock = workspace.locator('.floating-assistant')
  await expect(dock).toBeVisible()
  const dockUsage = dock.locator('.context-usage')
  // 浮窗按目录映射绑定写作代理：预览显示其绑定模型，占用 0
  await expect(dockUsage.locator('.context-usage-model')).toHaveText(`预览供应商 / ${WRITER_MODEL}`, { timeout: 15_000 })
  await expect(dockUsage).toContainText('输入 0')

  // 设置页（列表窗口）改名供应商并保存 → 广播 modelBindings → 工作台浮窗预览就地刷新
  await session.page.evaluate(() => { window.location.hash = '#/settings' })
  await expect(session.page.locator('.settings-layout')).toBeVisible()
  await session.page.locator('.settings-nav-item').filter({ hasText: '供应商配置' }).click()
  // 编辑按钮在卡片头部 .provider-card-head 下（不是 .provider-card-actions——那是残留 CSS，
  // 模板里按钮直接挂在 head）；模型标签的「编辑」按钮在 .provider-card-models，限定 head 可避开。
  await session.page.locator('.provider-card').filter({ hasText: '预览供应商' }).locator('.provider-card-head').getByRole('button', { name: '编辑' }).click()
  const dialog = session.page.locator('[role="dialog"]').filter({ hasText: '供应商名称' }).first()
  await expect(dialog).toBeVisible()
  await dialog.getByPlaceholder('供应商名称').fill('预览供应商改名')
  await dialog.getByRole('button', { name: '保存' }).click()
  await expect(dialog).toBeHidden()

  await expect(dockUsage.locator('.context-usage-model')).toHaveText(`预览供应商改名 / ${WRITER_MODEL}`, { timeout: 15_000 })
  // 落盘真源同步：models.json 的 name 已更新
  const models = JSON.parse(await readFile(join(session.workspaceRoot, '.inkmind', 'models.json'), 'utf-8')) as {
    providers: Array<{ id: string; name: string }>
  }
  expect(models.providers.find(provider => provider.id === PROVIDER_ID)?.name).toBe('预览供应商改名')
})
