/**
 * 专项 E2E：代理空态快捷建议（按代理预设 + 可配置）。
 *
 * 覆盖：
 *   A1 右侧面板空态展示当前代理（默认通用代理）的预设建议。
 *   A2 切换代理后空态建议切换为该代理预设集合。
 *   A3 设置页「代理快捷建议」面板改名保存并落盘（agent-suggestions.json）。
 *   A4 重开工作台后切换写作代理，空态展示自定义建议且点击原文发送。
 *   A5 悬浮窗绑定写作代理后空态同步展示该代理自定义建议。
 *   A6 自定义代理按领域隔离进入对应选择器：设置窗登记建议后，小说窗与列表全局助手切到各自领域自定义代理即换集合（跨端同一表）。
 */
import { test, expect, type Page, type Locator } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { dismissAgentSwitchConfirm } from './helpers/agent-switch-confirm'
import { novelDir, readJson } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'
import { factoryToolBindingsWith, readFactoryAgentSuggestions } from './fixtures/factory-json'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'
import { writeAgentPresetsFixture } from './helpers/agent-presets'

test.setTimeout(180_000)

let AGENT: FactoryAgentLabels
let session: ElectronSession
let workspace: Page
let mockServer: http.Server | null = null
let mockPort = 0

const novelName = '代理建议测试'

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'test' }
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: '这是 mock 模型的普通回复。' }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
  })
  // error 事件（如 EADDRINUSE）必须 reject，否则 Promise 永不结算、beforeAll 静默挂起
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server))
  return promise
}

/** 把 mock 供应商 + 代理配置写入工作空间（必须在打开小说工作台前：dsh 运行时按窗口惰性初始化） */
async function seedProviderConfig() {
  // 工作空间配置根 = config.json 指向的 workspaceRoot（小说目录的父级），与 floating-assistant-loop 同口径
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [] }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, 'mock'), null, 2), 'utf-8')
  // 新架构：工作空间 .inkmind/ 全量文件即运行时真源（应用启动已完成出厂种子，夹具写入 = 直接覆盖种子副本）。
  // mock 用例不依赖代理人设：agent-presets.yml 只写基础条目（各代理无人设片段，不影响断言）；
  // 工具绑定夹具以仓库 defaults/ 全量绑定表为基底、仅覆盖被测条目（全量文件不再与出厂合并，未覆盖条目保留出厂值）；
  // 目录映射沿用种子副本（defaults/agents/directory-mapping.json 已含 正文/→writer），无需夹具。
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
  const opened = session.app.waitForEvent('window').catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows()[session.app.windows().length - 1]
  if (workspace === session.page) throw new Error('工作台窗口未打开：waitForEvent 未触发且回退窗口为主页')
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
  // 右侧 AI 面板默认打开；本套测试依赖其空态建议区，未打开时显式打开
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
}

/** 打开代理下拉并选择指定代理（n-select 虚拟滚动：归位顶部后向下步进，同 real-chat-panel 口径） */
async function selectAgent(ws: Page, agentLabel: string) {
  const select = ws.locator('.workspace-panel.open .agent-select')
  await pickSelectOption(ws, select, agentLabel, async () => {
    // 切换代理二次确认（有历史时弹框）：确认后继续，否则后续 chat-empty 断言卡死
    await dismissAgentSwitchConfirm(ws)
  })
}

/** 打开 n-select 并选中目标选项：菜单虚拟滚动，目标不在渲染窗口内时逐屏下移（小说窗口/设置窗/列表窗同口径） */
async function pickSelectOption(scope: Page, select: Locator, optionText: string, onPicked?: () => Promise<void>): Promise<void> {
  const option = scope.locator('.n-base-select-option').filter({ hasText: optionText }).first()
  for (let attempt = 0; attempt < 3; attempt++) {
    await select.click()
    await scope.waitForTimeout(300)
    await scope.evaluate(() => {
      const el = document.querySelector('.n-base-select-menu .v-vl') as HTMLElement | null
      if (el) el.scrollTop = 0
    })
    await scope.waitForTimeout(120)
    for (let step = 0; step < 16; step++) {
      if (await option.isVisible().catch(() => false)) break
      const scrolled = await scope.evaluate(() => {
        const menu = document.querySelector('.n-base-select-menu')
        if (!menu) return false
        const el = (menu.querySelector('.v-vl') ?? menu) as HTMLElement
        if (el.scrollHeight <= el.clientHeight) return false
        const before = el.scrollTop
        el.scrollBy(0, 100)
        return el.scrollTop !== before
      })
      if (!scrolled) break
      await scope.waitForTimeout(120)
    }
    if (await option.isVisible().catch(() => false)) {
      if (await option.click({ timeout: 5_000 }).then(() => true).catch(() => false)) {
        await onPicked?.()
        return
      }
    }
    await scope.keyboard.press('Escape')
    await scope.waitForTimeout(200)
  }
  throw new Error(`下拉中未找到选项「${optionText}」`)
}

/** 正文目录新建章节并打开标签页（悬浮窗绑定需要当前文件） */
async function prepareChapter(fileName: string, content: string): Promise<void> {
  const chapterPath = join(novelDir(session, novelName), '正文', `${fileName}.txt`)
  await mkdir(join(novelDir(session, novelName), '正文'), { recursive: true })
  await writeFile(chapterPath, content, 'utf-8')
  const sidebar = workspace.locator('.workspace-sidebar')
  await sidebar.getByTitle('刷新').click()
  const bodyDir = sidebar.locator('.file-tree-node.is-directory').filter({ hasText: '正文' }).first()
  if (!((await bodyDir.getAttribute('class')) ?? '').includes('is-expanded')) await bodyDir.click()
  await sidebar.locator('.file-tree-name', { hasText: fileName }).first().click()
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toBeVisible({ timeout: 10_000 })
}

/** 空态建议按钮文案轮询断言：切代理经异步 IPC 生效，单次读取会采样到切换前旧集合（A2/A4 竞态根因） */
async function expectSuggestions(scope: Locator, expected: string[]) {
  await expect.poll(
    async () => (await scope.locator('.chat-empty-suggestions button').allTextContents()).map(t => t.trim()),
    { timeout: 15_000, intervals: [200] },
  ).toEqual(expected)
}

async function expectSuggestionsFirst(scope: Locator, expected: string) {
  await expect.poll(
    async () => ((await scope.locator('.chat-empty-suggestions button').first().textContent()) ?? '').trim(),
    { timeout: 15_000, intervals: [200] },
  ).toBe(expected)
}

async function expectSuggestionsContain(scope: Locator, expected: string) {
  await expect.poll(
    async () => (await scope.locator('.chat-empty-suggestions button').allTextContents()).map(t => t.trim()),
    { timeout: 15_000, intervals: [200] },
  ).toContain(expected)
}

// 出厂预设建议文案真源 defaults/constants.json defaultAgentSuggestions（beforeAll 读入，文案改写即自动跟随）
let GENERAL_SUGGESTIONS: string[] = []
let OUTLINE_SUGGESTIONS: string[] = []
let WRITER_SUGGESTIONS: string[] = []
const CUSTOM_WRITER_FIRST = '武侠化续写当前章节'
const CUSTOM_AGENT_ID = 'e2e-suggest'
const CUSTOM_AGENT_NAME = '建议测试代理'
const CUSTOM_AGENT_FIRST = '按我的规格改写第一章'
const CUSTOM_GLOBAL_AGENT_ID = 'e2e-suggest-global'
const CUSTOM_GLOBAL_AGENT_NAME = '建议测试全局代理'
const CUSTOM_GLOBAL_FIRST = '按全局规格梳理大纲'

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  const factorySuggestions = await readFactoryAgentSuggestions()
  GENERAL_SUGGESTIONS = factorySuggestions['novel-general'].map(entry => entry.text)
  OUTLINE_SUGGESTIONS = factorySuggestions['novel-outline'].map(entry => entry.text)
  WRITER_SUGGESTIONS = factorySuggestions['novel-writer'].map(entry => entry.text)
  session = await launchElectronSession('agent-suggestions')
  await seedProviderConfig()
  await openWorkspace()
})

test.afterAll(async () => {
  try {
    if (session) await closeElectronSession(session)
  } finally {
    // 无论会话关闭成败都释放 mock 服务端口，避免泄漏占用殃及后续运行
    if (mockServer) {
      const { promise, resolve } = Promise.withResolvers<void>()
      mockServer.close(() => resolve())
      await promise
    }
  }
})

// 用例间强顺序耦合（A3 保存的配置由 A4/A5 消费）：serial 模式，前置失败后续跳过
test.describe('代理空态快捷建议', () => {
  test.describe.configure({ mode: 'serial' })

  test('A1: 默认通用代理空态展示通用预设建议', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    await expect(panel.locator('.chat-empty')).toBeVisible({ timeout: 10_000 })
    await expectSuggestions(panel, GENERAL_SUGGESTIONS)
  })

  test('A2: 切换代理后空态建议切换为该代理预设', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    await selectAgent(workspace, AGENT['novel-outline'])
    await expectSuggestions(panel, OUTLINE_SUGGESTIONS)
    await selectAgent(workspace, AGENT['novel-general'])
    await expectSuggestions(panel, GENERAL_SUGGESTIONS)
  })

  test('A3: 设置面板改名写作代理首条建议并落盘', async () => {
    const settingsOpened = session.app.waitForEvent('window')
    await workspace.locator('.topbar-btn[title="设置"]').click()
    const settingsWin = await settingsOpened
    await expect(settingsWin.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })

    await settingsWin.locator('.settings-nav-item').filter({ hasText: '代理快捷建议' }).click()
    const panel = settingsWin.locator('.suggestions-panel')
    await expect(panel).toBeVisible({ timeout: 10_000 })

    // 切换到写作代理编辑
    await panel.locator('#agent-suggestions-agent').click()
    const option = settingsWin.locator('.n-base-select-option').filter({ hasText: AGENT['novel-writer'] }).first()
    await expect(option).toBeVisible({ timeout: 5_000 })
    await option.click()
    // 条目数取出厂建议真源（建议表随需求增删，用例不写死条数）
    await expect(panel.locator('.action-item')).toHaveCount(WRITER_SUGGESTIONS.length, { timeout: 10_000 })
    await expect(panel.locator('.action-item').first().locator('textarea')).toHaveValue(WRITER_SUGGESTIONS[0])

    await panel.locator('.action-item').first().locator('textarea').fill('武侠化续写当前章节')
    await panel.getByRole('button', { name: '保存' }).click()
    await expect(settingsWin.locator('.n-message').filter({ hasText: '代理快捷建议已保存' })).toBeVisible({ timeout: 10_000 })

    const persisted = await readJson<Record<string, Array<{ id: string; text: string }>>>(
      join(session.workspaceRoot, '.inkmind', 'agent-suggestions.json'),
    )
    expect(persisted['novel-writer'][0]).toMatchObject({ text: CUSTOM_WRITER_FIRST })
    expect(persisted['novel-general'][0]).toMatchObject({ text: GENERAL_SUGGESTIONS[0] })

    await settingsWin.close()
  })

  test('A4: 重开工作台后写作代理空态展示自定义建议且点击发送', async () => {
    // 设置窗保存仅更新设置窗内 store：关闭工作台窗口并从列表重开，新挂载组件经 IPC 重读配置（同 fix-verification V10 口径）
    const listWin = session.app.windows().find(w => w !== workspace && w !== session.page) ?? session.page
    const reopened = session.app.waitForEvent('window')
    await workspace.close()
    await listWin.locator('.novel-card').filter({ hasText: novelName }).click()
    workspace = await reopened
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
    await setViewport(session.app, workspace, { width: 2560, height: 1440 })
    if (await workspace.locator('.workspace-panel.open').count() === 0) {
      await workspace.getByRole('button', { name: 'AI 助手' }).click()
    }
    const panel = workspace.locator('.workspace-panel.open')
    await expect(panel).toBeVisible({ timeout: 10_000 })

    await selectAgent(workspace, AGENT['novel-writer'])
    await expectSuggestionsFirst(panel, CUSTOM_WRITER_FIRST)

    // 点击建议原文发送：用户消息即时上屏，mock 流式回复后发送按钮复位
    await panel.locator('.chat-empty-suggestions button').first().click()
    await expect(workspace.locator('.chat-message.user').last()).toContainText(CUSTOM_WRITER_FIRST)
    await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
    const last = workspace.locator('.chat-message').last()
    await expect(last.locator('.error-hint')).toHaveCount(0)
  })

  test('A5: 悬浮窗绑定写作代理后空态同步自定义建议', async () => {
    await prepareChapter('第一章', '第一段：夜色像墨汁一样浸透了整条街道。\n')
    await workspace.getByTitle('写作助手（绑定当前文件）').click()
    const dock = workspace.locator('.floating-assistant')
    await expect(dock).toBeVisible({ timeout: 10_000 })
    await expect(dock.locator('.bound-agent')).toContainText(AGENT['novel-writer'])
    await expectSuggestionsContain(dock, CUSTOM_WRITER_FIRST)
    await dock.getByRole('button', { name: '关闭' }).click()
    await expect(dock).toBeHidden()
  })

  test('A6: 自定义代理按领域隔离进入对应选择器，设置窗登记建议后切换即换集合', async () => {
    // 1) 设置窗新建自定义代理（领域隔离：小说工作台与列表页全局助手各用本领域代理）
    const settingsOpened = session.app.waitForEvent('window')
    await workspace.locator('.topbar-btn[title="设置"]').click()
    const settingsWin = await settingsOpened
    await expect(settingsWin.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })
    const form = settingsWin.locator('.n-modal').filter({ hasText: '新建自定义代理' })
    /** 在设置窗创建自定义代理：domainLabel 为表单「领域」单选可见文案（内置默认小说） */
    const createCustomAgent = async (id: string, name: string, domainLabel: string) => {
      await settingsWin.locator('.settings-nav-item').filter({ hasText: '自定义代理' }).click()
      await expect(settingsWin.locator('.custom-agents-panel')).toBeVisible({ timeout: 10_000 })
      const createAgentBtn = settingsWin.getByRole('button', { name: '新建自定义代理' })
      await expect(createAgentBtn).toBeVisible({ timeout: 15_000 })
      // n-modal card 弹窗的可及名落在内部 heading 上（对话框本身无名），按 .n-modal + 文案定位（同 provider-manual 口径）
      // 重载下弹窗可能姗姗来迟（长跑第 N 次开窗时实测 >10s）：有界重试一次（与 dragConnect 同口径），仍不出现则失败
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await createAgentBtn.click()
        const appeared = await form.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true).catch(() => false)
        if (appeared) break
      }
      await expect(form).toBeVisible({ timeout: 5_000 })
      await form.locator('.n-form-item').filter({ hasText: '代理 ID' }).locator('input').fill(id)
      await form.locator('.n-form-item').filter({ hasText: '名称' }).locator('input').fill(name)
      await form.locator('.n-form-item').filter({ hasText: '人设指令' }).locator('textarea').fill('你是短句风格的改写助手。')
      // 领域：naive-ui n-radio 的原生 input 隐藏，点可见标签（值真源 agents.domainLabels）
      if (domainLabel !== '小说代理') {
        await form.locator('.n-radio').filter({ hasText: domainLabel }).click()
      }
      await form.getByRole('button', { name: '保存' }).click()
      await expect(settingsWin.locator('.n-message').filter({ hasText: '自定义代理已保存' }).last()).toBeVisible({ timeout: 10_000 })
    }
    /** 同窗「代理快捷建议」面板编辑指定代理首条建议并落盘 */
    const configureFirstSuggestion = async (agentName: string, text: string) => {
      await settingsWin.locator('.settings-nav-item').filter({ hasText: '代理快捷建议' }).click()
      const suggestPanel = settingsWin.locator('.suggestions-panel')
      await expect(suggestPanel).toBeVisible({ timeout: 10_000 })
      await pickSelectOption(settingsWin, suggestPanel.locator('#agent-suggestions-agent'), agentName)
      await expect(suggestPanel.locator('.action-item')).toHaveCount(GENERAL_SUGGESTIONS.length, { timeout: 10_000 })
      await suggestPanel.locator('.action-item').first().locator('textarea').fill(text)
      await suggestPanel.getByRole('button', { name: '保存' }).click()
      await expect(settingsWin.locator('.n-message').filter({ hasText: '代理快捷建议已保存' }).last()).toBeVisible({ timeout: 10_000 })
    }
    await createCustomAgent(CUSTOM_AGENT_ID, CUSTOM_AGENT_NAME, '小说代理')
    await createCustomAgent(CUSTOM_GLOBAL_AGENT_ID, CUSTOM_GLOBAL_AGENT_NAME, '全局助手')
    await configureFirstSuggestion(CUSTOM_AGENT_NAME, CUSTOM_AGENT_FIRST)
    await configureFirstSuggestion(CUSTOM_GLOBAL_AGENT_NAME, CUSTOM_GLOBAL_FIRST)
    const persisted = await readJson<Record<string, Array<{ text: string }>>>(
      join(session.workspaceRoot, '.inkmind', 'agent-suggestions.json'),
    )
    expect(persisted[CUSTOM_AGENT_ID][0]).toMatchObject({ text: CUSTOM_AGENT_FIRST })
    expect(persisted[CUSTOM_GLOBAL_AGENT_ID][0]).toMatchObject({ text: CUSTOM_GLOBAL_FIRST })
    await settingsWin.close()

    // 2) 小说窗口：切到领域为小说的自定义代理（有历史消息 → 二次确认；切换沿用跨代理上下文接力，
    //    消息不清空，空态建议要经「新建会话」清场才可见）
    await selectAgent(workspace, CUSTOM_AGENT_NAME)
    await expect(workspace.locator('.workspace-panel.open .agent-select')).toContainText(CUSTOM_AGENT_NAME)
    const newSession = workspace.locator('.workspace-panel.open .panel-btn[title="新建会话"]')
    await newSession.click()
    // 有历史消息时「新建会话」弹二次确认；空会话直接轮换（确认框语义由 agent-switch-confirm SW-04 专项覆盖）
    const newSessionDialog = workspace.locator('.n-dialog').filter({ hasText: '新建会话' })
    if (await newSessionDialog.waitFor({ state: 'visible', timeout: 2_000 }).then(() => true).catch(() => false)) {
      await newSessionDialog.getByRole('button', { name: '新建会话', exact: true }).click()
      await expect(newSessionDialog).toBeHidden({ timeout: 10_000 })
    }
    await expectSuggestionsFirst(workspace.locator('.workspace-panel.open'), CUSTOM_AGENT_FIRST)

    // 3) 列表页全局助手：跨窗口 customAgents/agentSuggestions 广播刷新选择器与建议表，
    //    领域为全局的自定义代理进入全局助手选择器，切到即换集合
    const listWin = session.page
    const fab = listWin.locator('.ga-fab')
    if (!(await listWin.locator('.ga-panel').isVisible().catch(() => false))) {
      await fab.click()
      await expect(listWin.locator('.ga-panel')).toBeVisible({ timeout: 10_000 })
    }
    const gaPanel = listWin.locator('.ga-panel')
    await pickSelectOption(listWin, gaPanel.locator('.chat-panel-agent .agent-select'), CUSTOM_GLOBAL_AGENT_NAME)
    // 全局助手会话为空：切到该代理即空态换集合（跨窗口广播已刷新选择器与建议表）
    await expectSuggestionsFirst(gaPanel, CUSTOM_GLOBAL_FIRST)
  })
})
