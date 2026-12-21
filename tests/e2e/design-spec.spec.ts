import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { seedOutlineFile, novelDir } from './helpers/workspace'
import { readFactoryJson } from './fixtures/factory-json'

test.describe.configure({ mode: 'serial' })
test.setTimeout(20_000)

let session: ElectronSession
let workspace: Page
const novelName = '设计契约小说'

async function createNovel() {
  await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
  const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(dialog).toBeHidden()
  await expect(session.page.locator('.novel-card')).toContainText(novelName)
}

async function openWorkspace() {
  let windowWaitError: unknown = null
  // 显式 timeout 必须小于测试超时（20s）：否则 waitForEvent 默认 30s 挂起到测试超时，
  // catch 与 findWorkspaceWindow 兜底永不可达，只留下通用 TimeoutError
  const opened = session.app.waitForEvent('window', { timeout: 5_000 }).catch((error: unknown) => { windowWaitError = error; return null })
  await session.page.locator('.novel-card').filter({ hasText: novelName }).click()
  const candidate = await opened
  // 验证捕获窗口确为工作台（防止更新提示等非工作台窗口混入，与 workspace-features.spec.ts:31-35 对齐）：
  // 限时等待 shell 渲染（保留原 10s 容差）；未通过则回退 findWorkspaceWindow 轮询兜底
  if (candidate && await candidate.locator('.workspace-shell').waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false)) {
    workspace = candidate
  } else {
    workspace = await findWorkspaceWindow(windowWaitError)
  }
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 10_000 })
  await workspace.getByRole('button', { name: '打开项目导航' }).first().click()
  await expect(workspace.getByRole('tree', { name: '作品文件树' })).toBeVisible()
}

async function findWorkspaceWindow(windowWaitError: unknown = null): Promise<Page> {
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const candidate of session.app.windows()) {
      if (await candidate.locator('.workspace-shell').isVisible().catch(() => false)) return candidate
    }
    await session.page.waitForTimeout(100)
  }
  const reason = windowWaitError instanceof Error ? `（waitForEvent 失败：${windowWaitError.message}）` : ''
  throw new Error(`未找到小说工作台窗口${reason}`)
}

test.beforeAll(async () => {
  // 全新工作空间不预置供应商或模型绑定，空态引导天然可达。
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-design-spec-'))
  await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
  session = await launchElectronSession('design-spec', { workspaceRoot })
})
test.afterAll(async () => { await closeElectronSession(session) })

test('PAGE-001: list page renders the approved header, list semantics, and creation controls', async () => {
  await expect(session.page.locator('.app-header')).toBeVisible()
  await expect(session.page.locator('.app-header')).toContainText('InkMind')
  await expect(session.page.locator('.app-header').getByRole('button', { name: '新建小说' })).toBeVisible()
  await expect(session.page.getByRole('button', { name: '设置' })).toBeVisible()
  await createNovel()
  await expect(session.page.locator('.novel-list-grid')).toHaveAttribute('role', 'list')
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  await expect(card).toHaveAttribute('role', 'listitem')
  // 新契约：卡片无篇幅分类徽章（篇幅不是软件维度；「篇」是篇幅类文案唯一的汉字标记）
  await expect(card).not.toContainText(/篇/)
  // 锚定数字边界：避免 '10 章正文'/'20 章正文' 也匹配 /0\s*章正文/；
  // 副标题创建日期与章数在 textContent 中相邻（'…/9/160 章正文'），断言须落在进度 span 内
  await expect(card.locator('.novel-progress-text')).toContainText(/(?<!\d)0\s*章正文/)
  await expect(card.getByRole('button', { name: '打开' })).toBeVisible()
  await expect(card.getByRole('button', { name: '删除' })).toBeVisible()
  // 书号解耦：目录名=随机 ID，经记录反查；仍为工作空间根直接子目录（不在 novels/ 子目录下）
  const novelPath = novelDir(session, novelName)
  expect(existsSync(novelPath)).toBe(true)
  expect(dirname(novelPath)).toBe(session.workspaceRoot)
  // 新契约：初始目录为空，PAGE-002 依赖的总纲文档由测试自行落盘（打开工作台前）
  await seedOutlineFile(session, novelName)
})

test('PAGE-002: the approved workspace contract opens files and autosaves', async () => {
  await openWorkspace()
  // role="application" 已移除（读屏器浏览模式被整体退出而应用未实现完整键盘漫游）：改钉 aria-label 语义
  await expect(workspace.locator('.workspace-shell')).toHaveAttribute('aria-label', `作品工作空间 - ${novelName}`)
  const tree = workspace.getByRole('tree', { name: '作品文件树' })
  await expect(tree).toBeVisible()
  // 未打开文件时展示宣纸空态，打开后才是画布
  await expect(workspace.locator('.canvas-empty-state')).toBeVisible()
  await tree.getByText('总纲', { exact: true }).click()
  await tree.getByText('00-总纲.md', { exact: true }).click()
  await expect(workspace.locator('.canvas-surface')).toBeVisible()
  await expect(workspace.locator('.file-tabs')).toHaveAttribute('role', 'tablist')
  await expect(workspace.locator('.file-tab[role="tab"]')).toHaveAttribute('aria-selected', 'true')
  const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
  await expect(editor).toBeVisible()
  await editor.fill('设计契约自动保存')
  await expect.poll(async () => readFile(join(novelDir(session, novelName), '总纲', '00-总纲.md'), 'utf-8')).toContain('设计契约自动保存')
})

test('PAGE-002b: AI panel toggles and exposes the approved controls', async () => {
  if (!workspace || workspace.isClosed()) {
    const card = session.page.locator('.novel-card').filter({ hasText: novelName })
    if (await card.count() === 0) await createNovel()
    await openWorkspace()
  }
  const toggle = workspace.getByRole('button', { name: 'AI 助手' })
  // 状态隔离：前序用例可能已打开面板
  if (await workspace.locator('.workspace-panel.open').count()) await toggle.click()
  const panel = workspace.locator('.workspace-panel')
  await toggle.click()
  await expect(panel).toHaveClass(/open/)
  await expect(panel.locator('.agent-select')).toBeVisible()
  await expect(panel.getByRole('button', { name: '添加工作空间文件' })).toBeVisible()
  await expect(panel.locator('.ink-scope-action[aria-label="添加外部文件"]')).toBeVisible()
  // AGENTS.md 为记忆文件：主进程恒注入，scope-bar 不展示、选择对话框不列出
  await expect(panel.locator('.chat-composer-scope .n-tag').filter({ hasText: 'AGENTS.md' })).toHaveCount(0)
  await panel.getByRole('button', { name: '添加工作空间文件' }).click()
  const contextDialog = workspace.getByRole('dialog').filter({ hasText: '选择工作空间文件' })
  await expect(contextDialog.locator('.n-tree-node').filter({ hasText: 'AGENTS.md' })).toHaveCount(0)

  await contextDialog.getByRole('button', { name: '取消' }).click()
  await expect(panel.locator('.chat-textarea textarea')).toBeEnabled()
  await panel.getByRole('button', { name: '收起面板' }).click()
  await expect(panel).not.toHaveClass(/open/)
})

test('PAGE-003: settings uses the approved navigation and workspace default', async () => {
  await session.page.evaluate(() => { window.location.hash = '#/settings' })
  // 出厂代理清单键数（defaults/constants.json agents.labels 单一真源）：绑定行数与代理配置列表行数均由此派生
  const factory = await readFactoryJson<{ agents: { labels: Record<string, unknown> } }>('constants.json')
  await expect(session.page.locator('.settings-layout')).toBeVisible()
  // 导航宽度是设计令牌决策（232px：容纳「作品存放目录」等最长条目 + 胶囊内衬），非业务常量
  await expect(session.page.locator('.settings-nav')).toHaveCSS('width', '232px')
  await expect(session.page.locator('.settings-nav-item').filter({ hasText: '作品存放目录' })).toBeVisible()
  await expect(session.page.locator('.workspace-panel')).toContainText(session.workspaceRoot)
  await expect(session.page.getByRole('button', { name: '选择目录' })).toBeVisible()

  for (const panel of ['供应商配置', '模型与代理绑定', '代理配置', '技能管理']) {
    // 统一用导航项作用域定位：避免内容区同文本触发 strict mode 多匹配
    await session.page.locator('.settings-nav-item').filter({ hasText: panel }).click()
    await expect(session.page.locator('.settings-content')).toContainText(panel)
    if (panel === '模型与代理绑定') {
      // 无模型时绑定面板展示「前往供应商配置」引导；播种一个模型后绑定清单可见
      await expect(session.page.locator('.binding-empty-guide')).toBeVisible()
      await session.page.evaluate(async () => {
        const saved = await window.inkmind.settings.providerSave({ name: '设计契约供应商', apiKey: 'sk-design', baseUrl: 'http://127.0.0.1:9', api: 'openai-completions' })
        await window.inkmind.settings.modelSave({ providerId: saved.id, models: [{ id: 'design-model', providerId: saved.id, label: 'design-model' }], replace: true })
      })
      // store 模型表挂载期加载：播种后重载页面使绑定清单识别新模型
      await session.page.reload()
      await expect(session.page.locator('.settings-layout')).toBeVisible()
      await session.page.locator('.settings-nav-item').filter({ hasText: '模型与代理绑定' }).click()
      // 绑定清单行数 == 出厂代理清单键数（defaults/constants.json agents.labels 键集派生，单一真源免字面量漂移）
      await expect(session.page.locator('.binding-panel-item')).toHaveCount(Object.keys(factory.agents.labels).length)
    }
  }
  // 代理配置：只读列表 + 设置弹窗（base 提示词与每代理的人设/技能/权限/工具全部收进弹窗）
  await session.page.locator('.settings-nav-item').filter({ hasText: '代理配置' }).click()
  const agentsPanel = session.page.locator('.agents-prompt-panel')
  await expect(agentsPanel).toBeVisible()
  // 页面只读：列表内不存在任何可编辑控件
  await expect(agentsPanel.locator('textarea, input')).toHaveCount(0)
  // 列表行数 = 全局基础提示词行 + agents.labels 内置代理数量（defaults/constants.json 单一真源派生，免字面量漂移）
  await expect(agentsPanel.locator('.agent-list-item')).toHaveCount(Object.keys(factory.agents.labels).length + 1)
  await expect(agentsPanel.locator('.agent-list-item').filter({ hasText: '全局基础提示词' })).toBeVisible()
  // 代理按通用/全局/小说/剧本四个标签页展示；默认小说代理页可见
  await expect(agentsPanel.locator('[data-testid="agent-category-tab-common"]')).toContainText('通用代理')
  await expect(agentsPanel.locator('[data-testid="agent-category-tab-global"]')).toContainText('全局代理')
  await expect(agentsPanel.locator('[data-testid="agent-category-tab-novel"]')).toContainText('小说代理')
  await expect(agentsPanel.locator('[data-testid="agent-category-tab-screenplay"]')).toContainText('剧本代理')
  // general 弹窗：技能走已启用全集豁免（只给说明不给勾选面）；工具绑定逐项可勾选
  // 仅展示当前代理可绑定的通用工具与小说工具（全局/剧本工具不可选）
  await agentsPanel.locator('.agent-list-item').filter({ hasText: '小说通用代理' }).getByRole('button', { name: '设置' }).click()
  const configModal = session.page.locator('.agent-config-modal')
  await expect(configModal).toBeVisible()
  await expect(configModal).toContainText('领域通用代理自动使用本领域全部已启用技能，无需配置')
  await expect(configModal.locator('.tool-group').first()).toBeVisible()
  await expect(configModal.locator('.tool-group').filter({ hasText: '通用工具' })).toHaveCount(1)
  await expect(configModal.locator('.tool-group').filter({ hasText: '小说工具' })).toHaveCount(1)
  await expect(configModal.locator('.tool-group').filter({ hasText: '全局工具' })).toHaveCount(0)
  await expect(configModal.locator('.tool-group').filter({ hasText: '剧本工具' })).toHaveCount(0)
  await expect(configModal).toContainText('仅展示当前代理可绑定的通用工具与当前领域工具')
  await configModal.getByRole('button', { name: '完成' }).click()
  await expect(configModal).toBeHidden()
  // 非 general 代理弹窗：同款工具分类勾选区（research/publish/outline/writer 等同样可逐项取消出厂绑定）
  await agentsPanel.locator('.agent-list-item').filter({ hasText: '小说设定' }).getByRole('button', { name: '设置' }).click()
  await expect(configModal).toBeVisible()
  await expect(configModal.locator('.tool-group').first()).toBeVisible()
  await expect(configModal.getByRole('checkbox').first()).toBeVisible()
  await configModal.getByRole('button', { name: '完成' }).click()
  await expect(configModal).toBeHidden()
})
