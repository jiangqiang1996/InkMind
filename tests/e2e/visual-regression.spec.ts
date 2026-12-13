import { test, expect, type Page, type ElectronApplication } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, setViewport, VISUAL_VIEWPORT, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, seedOutlineFile } from './helpers/workspace'
import { setTheme } from './helpers/theme'

// ============================================================
// 工具函数
// ============================================================

// 主题切换（THEME_BG/setTheme）统一由 helpers/theme.ts 提供（单一事实来源）

// 本套件截图阈值严于全局 0.02：文件级单一常量，调整阈值只改此处（20+ 处调用复用）。
// animations/caret 钉死：CodeMirror 光标闪烁与过渡动画会让首帧截图不稳定（VR-001/VR-020 曾 flaky）
const SHOT_OPTS = { maxDiffPixelRatio: 0.01, animations: 'disabled', caret: 'hide' } as const

/** 整窗工作台截图的确定性选项：在 SHOT_OPTS 基础上遮罩三类非确定像素——
 *  版本行的实时钟点（.version-file-meta「N 次 · HH:MM」与 .version-node time，随运行时刻漂移）、
 *  以及瞬态消息浮层（.n-message：外部变更横幅等一次性 toast 与截图时机竞态，VR-015 曾因此 flaky）。
 *  遮罩只盖像素不改布局，基线只随代码变化；不含时间文本的元素级截图（标签条/状态栏）沿用 SHOT_OPTS */
function stableWorkspaceShot(page: Page) {
  return {
    ...SHOT_OPTS,
    mask: [page.locator('.version-file-meta'), page.locator('.version-node time'), page.locator('.n-message')],
  }
}

/** 工作台首帧收敛：AI 消息列表挂载后在 nextTick 回底，窗口尺寸调整后浏览器会保留旧
 *  scrollTop，滚动未收敛时「回到底部」悬浮按钮会进入整窗截图并造成内容纵向位移
 *  （VR-011/013/019 在整套串行负载下 flaky）。截图前显式贴底并等瞬态入口消失。 */
async function settleChatList(page: Page): Promise<void> {
  const list = page.locator('.chat-message-list')
  if (await list.count()) {
    await list.evaluate(el => {
      el.scrollTop = el.scrollHeight
      el.dispatchEvent(new Event('scroll'))
    })
  }
  await expect(page.locator('.scroll-bottom-anchor')).toHaveCount(0, { timeout: 10_000 })
}

/** VR-014/VR-020 截图前的版本面板收敛等待：保存触发的版本库写入与 watcher 回流会让版本列表
 *  经历「首载→刷新」两次渲染，并可能弹出一次性外部变更 toast（与截图时机竞态，VR-014/015/020 曾 flaky）。
 *  收敛条件全为条件等待：底栏展开 → toast 若出现则等其退场 → 文件导航可见 → 面板 DOM 静默 800ms，
 *  截图只面对终态 */
async function settleVersionPanel(page: Page): Promise<void> {
  // 底栏常态折叠（44px 摘要条）：本助手要等版本面板收敛并随整窗截图，先确保它处于展开态（幂等）
  const collapse = page.locator('.timeline-collapse')
  if ((await collapse.getAttribute('aria-expanded')) === 'false') {
    await collapse.click()
    await expect(collapse).toHaveAttribute('aria-expanded', 'true')
  }
  const toastAppeared = await page.locator('.n-message').first()
    .waitFor({ state: 'visible', timeout: 1_500 })
    .then(() => true)
    .catch(() => false)
  if (toastAppeared) await expect(page.locator('.n-message')).toHaveCount(0, { timeout: 8_000 })
  await expect(page.locator('.version-file-meta').first()).toBeVisible({ timeout: 10_000 })
  await page.evaluate(() => new Promise<void>(resolve => {
    const target = document.querySelector('.version-timeline')
    if (!target) { resolve(); return }
    let timer = setTimeout(finish, 800)
    const observer = new MutationObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(finish, 800)
    })
    function finish() {
      observer.disconnect()
      clearTimeout(timer)
      resolve()
    }
    observer.observe(target, { subtree: true, childList: true, characterData: true, attributes: true })
  }))
}

/**
 * 拍摄前归零指针与焦点。
 *
 * 小说卡片有多处悬停/聚焦才显形的控件（作者名补录入口「添加作者名」默认 display:none、
 * hover 显形；编辑铅笔、删除入口同理）。这些入口显形会改变卡片高度与行数，于是
 * 「上一次交互把指针停在哪」直接决定截图尺寸：建书对话框居中，确认点击后指针正好落在
 * 卡片上，截图便比基线高 7px。此处把指针移到窗口左上角并清掉焦点，使截图只反映默认态。
 */
async function neutralizePointer(page: Page): Promise<void> {
  await page.mouse.move(2, 2)
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.() })
}

/** 导航到设置页（设置是独立窗口，非路由） */
async function goToSettings(page: Page, app: ElectronApplication): Promise<Page> {
  const opened = app.waitForEvent('window')
  await page.locator('[data-testid="settings-btn"]').first().click()
  const settingsPage = await opened
  await expect(settingsPage.locator('.settings-layout')).toBeVisible({ timeout: 10_000 })
  return settingsPage
}

/** 在设置页点击导航项 */
async function clickSettingsNav(page: Page, label: string) {
  // 精确匹配导航项文本：避免未来出现包含关系的导航项时命中多个元素
  const item = page.locator('.settings-nav-item').filter({ hasText: new RegExp(`^${label}$`) })
  await item.click()
  // 条件等待：导航项激活（替代固定 300ms 等待）
  await expect(item).toHaveClass(/active/, { timeout: 5_000 })
}
// ============================================================
test.describe('Visual Regression - Novel List Page', () => {
  let session: ElectronSession

  test.beforeAll(async () => {
    session = await launchElectronSession('visual-list')
    // 视觉基线尺寸与宿主工作区解耦：钉固定视口，截图只随代码变化（见 VISUAL_VIEWPORT 注释）
    await setViewport(session.app, session.page, VISUAL_VIEWPORT)
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('VR-001: 空状态 — 无小说时的列表页', async () => {
    await expect(session.page.locator('.novel-empty-state')).toBeVisible({ timeout: 5_000 })
    await neutralizePointer(session.page)
    await expect(session.page).toHaveScreenshot('novel-list-empty.png', {
      fullPage: true,
      ...SHOT_OPTS,
    })
  })

  test('VR-002: 应用头部 — header 区域', async () => {
    const header = session.page.locator('.app-header')
    const workspacePath = session.page.locator('[data-testid="workspace-path"]')
    await expect(header).toBeVisible()
    // Temporary workspace roots vary per test process; retain layout coverage
    // while excluding only that volatile text from the visual oracle.
    await workspacePath.evaluate(element => { element.style.visibility = 'hidden' })
    try {
      await expect(header).toHaveScreenshot('novel-list-header.png', {
        ...SHOT_OPTS,
      })
    } finally {
      await workspacePath.evaluate(element => { element.style.removeProperty('visibility') })
    }
  })
  test('VR-003: 创建小说对话框', async () => {
    // 新建入口收敛至顶部 AppHeader（列表区不再重复放置按钮）
    await session.page.locator('[data-testid="header-create-novel-btn"]').click()
    const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveScreenshot('novel-create-dialog.png', {
      ...SHOT_OPTS,
    })
    await session.page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  })

  test('VR-004: 卡片列表 — 单书列表页', async () => {
    // 篇幅不是软件维度：新书目录形态恒同，无需第二种样本，取一本常规本即可
    await createNovelViaUI(session.page, '视觉回归常规书')
    await expect(session.page.locator('.novel-card').filter({ hasText: '视觉回归常规书' })).toBeVisible()
    await neutralizePointer(session.page)
    await expect(session.page.locator('.novel-list-grid')).toHaveScreenshot('novel-list-with-cards.png', {
      fullPage: true,
      ...SHOT_OPTS,
    })
  })

  test('VR-005: 删除确认对话框', async () => {
    const card = session.page.locator('.novel-card').filter({ hasText: '视觉回归常规书' })
    if (await card.count() === 0) {
      await createNovelViaUI(session.page, '视觉回归常规书')
    }
    const deleteButton = card.locator('[data-testid^="delete-novel-"]')
    await deleteButton.click()
    const dialog = session.page.getByRole('dialog', { name: '删除确认' })
    await expect(dialog).toBeVisible({ timeout: 5_000 })
    // 对话框内嵌小说完整目录路径（e2e 工作区是 mkdtemp 随机名 + 8.3 短名）：路径长度逐 run 变化，
    // 换行数随之漂移会把下方内容整体推移——隐藏该行并固定高度占位（几何恒定，基线才可比）
    await dialog.evaluate((element) => {
      const style = document.createElement('style')
      style.id = 'e2e-freeze-delete-path'
      style.textContent = `
        .delete-confirm-path {
          visibility: hidden !important;
          height: 2.6em !important;
          overflow: hidden !important;
        }
      `
      document.head.appendChild(style)
    })
    try {
      await expect(dialog).toHaveScreenshot('novel-delete-dialog.png', {
        ...SHOT_OPTS,
      })
    } finally {
      await session.page.evaluate(() => document.getElementById('e2e-freeze-delete-path')?.remove())
    }
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden()
  })
})

// ============================================================
// 设置页
// ============================================================
test.describe('Visual Regression - Settings Page', () => {
  let session: ElectronSession
  let settingsPage: Page

  test.beforeAll(async () => {
    session = await launchElectronSession('visual-settings')
    const inkmindDir = join(session.workspaceRoot, '.inkmind')
    await mkdir(inkmindDir, { recursive: true })
    await writeFile(join(inkmindDir, 'models.json'), JSON.stringify({
      providers: [
        {
          id: 'visual-text',
          name: '视觉文本供应商',
          baseUrl: 'http://127.0.0.1:1/v1',
          api: 'openai-completions',
          models: [
            { id: 'visual-chat', name: '视觉对话模型' },
            { id: 'visual-reasoning', name: '视觉推理模型', reasoningEfforts: { off: null, high: 'high' } },
          ],
        },
        {
          id: 'visual-backup',
          name: '视觉备用供应商',
          baseUrl: 'http://127.0.0.1:2/v1',
          api: 'anthropic-messages',
          models: [{ id: 'visual-claude', name: '视觉备用模型' }],
        },
      ],
    }, null, 2), 'utf-8')
    await setViewport(session.app, session.page, VISUAL_VIEWPORT)
    settingsPage = await goToSettings(session.page, session.app)
    await setViewport(session.app, settingsPage, VISUAL_VIEWPORT)
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('VR-006: 设置页 — 默认面板（全局工作空间）', async () => {
    const layout = settingsPage.locator('.settings-layout')
    const workspacePath = settingsPage.locator('.workspace-path')
    await expect(layout).toBeVisible()
    await workspacePath.evaluate(element => { element.style.visibility = 'hidden' })
    try {
      await expect(layout).toHaveScreenshot('settings-workspace.png', {
        fullPage: true,
        ...SHOT_OPTS,
      })
    } finally {
      await workspacePath.evaluate(element => { element.style.removeProperty('visibility') })
    }
  })

  test('VR-007: 设置页 — 供应商配置面板', async () => {
    await clickSettingsNav(settingsPage, '供应商配置')
    await expect(settingsPage.locator('.provider-card')).toHaveCount(2)
    await expect(settingsPage.getByText('视觉文本供应商', { exact: true })).toBeVisible()
    await expect(settingsPage.getByText('视觉备用供应商', { exact: true })).toBeVisible()
    await expect(settingsPage.locator('.settings-layout')).toHaveScreenshot('settings-provider.png', {
      fullPage: true,
      ...SHOT_OPTS,
    })
  })

  test('VR-008: 设置页 — 模型与代理绑定面板', async () => {
    await clickSettingsNav(settingsPage, '模型与代理绑定')
    // 默认模型区异步加载：等待确定态挂载，避免加载骨架与最终布局互相漂移
    await expect(settingsPage.locator('.binding-default')).toBeVisible({ timeout: 30_000 })
    await expect(settingsPage.locator('.settings-layout')).toHaveScreenshot('settings-binding.png', {
      fullPage: true,
      ...SHOT_OPTS,
    })
  })

  test('VR-009: 设置页 — 代理配置合并面板', async () => {
    await clickSettingsNav(settingsPage, '代理配置')
    await expect(settingsPage.locator('.settings-layout')).toHaveScreenshot('settings-agent-config.png', {
      fullPage: true,
      ...SHOT_OPTS,
    })
  })

  test('VR-010: 设置页 — 技能管理面板', async () => {
    await clickSettingsNav(settingsPage, '技能管理')
    await expect(settingsPage.locator('.settings-layout')).toHaveScreenshot('settings-skill.png', {
      fullPage: true,
      ...SHOT_OPTS,
    })
  })
})

// ============================================================
// 工作空间（独立窗口）
// ============================================================
test.describe('Visual Regression - Workspace', () => {
  // VR-014→VR-015/016/017 共享已打开文件的工作空间状态：serial 模式下任一用例失败
  // 跳过后续且整组重试（默认 mode 下 CI retry 只重跑单个失败用例，而基线截图仍包含
  // VR-014 填充的内容，重试语义与基线不一致）；与 ui-interaction-audit.spec.ts 的做法对齐
  test.describe.configure({ mode: 'serial' })
  let session: ElectronSession
  let workspace: Page
  const novelName = '视觉回归工作台'

  test.beforeAll(async () => {
    session = await launchElectronSession('visual-workspace')
    await setViewport(session.app, session.page, VISUAL_VIEWPORT)
    await createNovelViaUI(session.page, novelName)
    // 新契约：初始目录为空；VR-014/VR-020 依赖的总纲文档由测试在打开工作台前落盘
    await seedOutlineFile(session, novelName)
    const opened = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: novelName }).locator('button').filter({ hasText: '打开' }).click()
    workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
    await setViewport(session.app, workspace, VISUAL_VIEWPORT)
    await settleChatList(workspace)
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('VR-011: 工作空间 — 默认布局（侧边栏 + 编辑器）', async () => {
    await expect(workspace.locator('.workspace-shell')).toBeVisible()
    await expect(workspace.locator('.workspace-sidebar')).toBeVisible()
    await expect(workspace).toHaveScreenshot('workspace-default-layout.png', {
      ...stableWorkspaceShot(workspace),
    })
  })

  test('VR-012: 工作空间 — 侧边栏文件树', async () => {
    await expect(workspace.locator('.workspace-sidebar')).toBeVisible()
    await expect(workspace.locator('.workspace-sidebar')).toHaveScreenshot('workspace-sidebar.png', {
      ...SHOT_OPTS,
    })
  })

  test('VR-013: 工作空间 — 编辑器区域（空状态）', async () => {
    // 编辑器区域在 workspace-body 内
    const editorArea = workspace.locator('.workspace-body')
    await expect(editorArea).toBeVisible()
    await expect(editorArea).toHaveScreenshot('workspace-editor-empty.png', {
      ...SHOT_OPTS,
    })
  })

  test('VR-014: 工作空间 — 打开文件后的编辑器', async () => {
    // 点击侧边栏分区导航「总纲」
    const sidebar = workspace.locator('.workspace-sidebar')
    await sidebar.locator('.section-btn').filter({ hasText: '总纲' }).click()
    // 条件等待：文件树节点渲染完成（替代固定 500ms 等待）
    const node = sidebar.locator('.file-tree-name', { hasText: '00-总纲.md' })
    await expect(node).toBeVisible({ timeout: 5_000 })
    // 点击文件树节点
    await node.click()
    const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    await expect(editor).toBeVisible({ timeout: 5_000 })
    await editor.fill('# 视觉回归测试\n\n这是一段用于视觉回归测试的示例文本。\n\n## 章节一\n\n故事从这里开始……')
    // 条件等待：编辑器内容渲染完成（替代固定 1000ms 等待）
    await workspace.waitForFunction(
      (snippet) => document.querySelector('.canvas-codemirror .cm-content')?.textContent?.includes(snippet) ?? false,
      '视觉回归测试',
      { timeout: 5_000 },
    )
    // 确定性等待：显式点工具栏保存（后台窗口的自动保存防抖受 Chromium 定时器节流，
    // 首跑曾 10s 内等不到 saved 瞬态；与 VR-020 同口径直达 saved 终态）
    await workspace.locator('.editor-toolbar-right button[aria-label="保存"]').click()
    // 首写含版本库对象初始化（isomorphic-git init + 首提交），后台窗口+整套件负载下可超 30s；
    // 重试时对象库已存在故快。60s 上限覆盖负载峰值，避免环境性 flaky
    await expect(workspace.locator('.editor-status-item.save-state-saved')).toBeVisible({ timeout: 60_000 })
    await expect(workspace.locator('.version-count')).toHaveText(/已加载 1 个版本/, { timeout: 10_000 })
    await expect(
      sidebar.locator('.file-tree-node').filter({ hasText: '00-总纲.md' }).locator('.file-word-count'),
    ).not.toHaveText('0 字', { timeout: 10_000 })
    await settleVersionPanel(workspace)
    await expect(workspace).toHaveScreenshot('workspace-editor-with-content.png', {
      ...stableWorkspaceShot(workspace),
    })
  })

  test('VR-015: 工作空间 — AI 面板打开', async () => {
    // 顺序依赖声明：本 describe 内 VR-014→VR-015/016/017 共享已打开文件的工作空间状态，
    // 截图基线包含 VR-014 填充的内容，不支持单用例 --grep 独立运行（serial workers:1 整文件执行）
    // 确保 AI 面板已打开
    if (!await workspace.locator('.workspace-panel.open').count()) {
      await workspace.keyboard.press('Control+KeyJ')
    }
    await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 5_000 })
    // 条件等待：面板输入区渲染完成（替代固定 500ms 等待）
    await expect(workspace.locator('.workspace-panel.open .chat-composer')).toBeVisible({ timeout: 5_000 })
    await expect(workspace).toHaveScreenshot('workspace-with-ai-panel.png', {
      ...stableWorkspaceShot(workspace),
    })
  })

  test('VR-016: 工作空间 — 文件标签页', async () => {
    // VR-014 已打开文件，FileTabs 必然渲染；若回归导致标签栏消失必须显式失败（不做静默跳过）
    const tabs = workspace.locator('.file-tabs')
    await expect(tabs).toBeVisible({ timeout: 5_000 })
    await expect(tabs).toHaveScreenshot('workspace-file-tabs.png', {
      ...SHOT_OPTS,
    })
  })

  test('VR-017: 工作空间 — 编辑器状态栏', async () => {
    // EditorStatusBar 在 EditorCanvas 中始终渲染；若回归导致状态栏消失必须显式失败
    const statusBar = workspace.locator('.editor-status-bar')
    await expect(statusBar).toBeVisible({ timeout: 5_000 })
    await expect(statusBar).toHaveScreenshot('workspace-status-bar.png', {
      ...SHOT_OPTS,
    })
  })
})

// ============================================================
// 暗色主题 — 列表页 + 工作空间（合并为单会话）
// ============================================================
test.describe('Visual Regression - Dark Theme', () => {
  let session: ElectronSession
  let workspace: Page
  const novelName = '暗色视觉回归'

  test.beforeAll(async () => {
    session = await launchElectronSession('visual-dark')
    // 切换到暗色主题（通过 JS 直接设置，无 UI 按钮）
    await setTheme(session.page, 'dark')
    await setViewport(session.app, session.page, VISUAL_VIEWPORT)
    await createNovelViaUI(session.page, novelName)
    // 新契约：初始目录为空；VR-020 依赖的总纲文档由测试在打开工作台前落盘
    await seedOutlineFile(session, novelName)
    // 打开工作空间窗口并设置暗色主题（供 VR-019/VR-020 共用，避免用例间隐式依赖：单独运行任一用例不再抛 undefined TypeError）
    const opened = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: novelName }).locator('button').filter({ hasText: '打开' }).click()
    workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
    await setTheme(workspace, 'dark')
    await setViewport(session.app, workspace, VISUAL_VIEWPORT)
    await settleChatList(workspace)
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('VR-018: 暗色主题 — 小说列表页', async () => {
    await expect(session.page.locator('.app-header')).toBeVisible()
    await neutralizePointer(session.page)
    await expect(session.page).toHaveScreenshot('dark-novel-list.png', {
      fullPage: true,
      ...SHOT_OPTS,
    })
  })

  test('VR-019: 暗色主题 — 工作空间默认布局', async () => {
    await expect(workspace).toHaveScreenshot('dark-workspace-layout.png', {
      ...stableWorkspaceShot(workspace),
    })
  })

  test('VR-020: 暗色主题 — 编辑器含内容', async () => {
    const sidebar = workspace.locator('.workspace-sidebar')
    await sidebar.locator('.section-btn').filter({ hasText: '总纲' }).click()
    // 条件等待：文件树节点渲染完成（替代固定 500ms 等待）
    const node = sidebar.locator('.file-tree-name', { hasText: '00-总纲.md' })
    await expect(node).toBeVisible({ timeout: 5_000 })
    await node.click()
    const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    await expect(editor).toBeVisible({ timeout: 5_000 })
    await editor.fill('# 暗色主题测试\n\n在暗色主题下的编辑器内容渲染。')
    // 条件等待：编辑器内容渲染完成（替代固定 1000ms 等待）
    await workspace.waitForFunction(
      (snippet) => document.querySelector('.canvas-codemirror .cm-content')?.textContent?.includes(snippet) ?? false,
      '暗色主题测试',
      { timeout: 5_000 },
    )
    // 确定性等待：显式点工具栏保存（handleSave 取消在途防抖并直达 saved 终态，
    // 自动保存的 saving→saved 窗口与后续标脏会产出混合瞬态帧——VR-020 多次 flaky 根因），
    // 再等状态栏「已保存」与版本历史读取完成（底栏摘要条出现版本数）后截图
    await workspace.locator('.editor-toolbar-right button[aria-label="保存"]').click()
    // 首写含版本库对象初始化（isomorphic-git init + 首提交），与 VR-014 同口径：60s 覆盖负载峰值
    await expect(workspace.locator('.editor-status-item.save-state-saved')).toBeVisible({ timeout: 60_000 })
    await expect(workspace.locator('.timeline-summary')).toContainText('个版本', { timeout: 10_000 })
    // 树字数回刷收敛（与 VR-014 同口径）：保存落盘后树节点字数经回读刷新，未收敛时截图钉住「0 字」瞬态帧
    await expect(
      sidebar.locator('.file-tree-node').filter({ hasText: '00-总纲.md' }).locator('.file-word-count'),
    ).not.toHaveText('0 字', { timeout: 10_000 })
    await settleVersionPanel(workspace)
    await expect(workspace).toHaveScreenshot('dark-workspace-editor.png', {
      ...stableWorkspaceShot(workspace),
    })
  })
})

// ============================================================
// 对话框与浮层
// ============================================================
test.describe('Visual Regression - Dialogs & Overlays', () => {
  let session: ElectronSession
  let workspace: Page
  const novelName = '对话框视觉回归'

  test.beforeAll(async () => {
    session = await launchElectronSession('visual-dialogs')
    await createNovelViaUI(session.page, novelName)
    const opened = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: novelName }).locator('button').filter({ hasText: '打开' }).click()
    workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
    await setViewport(session.app, workspace, VISUAL_VIEWPORT)
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('VR-021: 文件树右键菜单', async () => {
    const sidebar = workspace.locator('.workspace-sidebar')
    // 在目录节点上右键
    const dirNode = sidebar.locator('.file-tree-node.is-directory').first()
    await dirNode.click({ button: 'right' })
    const menu = workspace.locator('.tree-context-menu')
    await expect(menu).toBeVisible({ timeout: 3_000 })
    await expect(menu).toHaveScreenshot('workspace-context-menu.png', {
      ...SHOT_OPTS,
    })
    await workspace.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 2_000 })
  })

  test('VR-022: 新建文件对话框', async () => {
    const sidebar = workspace.locator('.workspace-sidebar')
    const dirNode = sidebar.locator('.file-tree-node.is-directory').first()
    await dirNode.click({ button: 'right' })
    const menu = workspace.locator('.tree-context-menu')
    await expect(menu).toBeVisible({ timeout: 3_000 })
    await menu.getByRole('menuitem', { name: '新建文件' }).click()
    const dialog = workspace.getByRole('dialog', { name: '新建文件' })
    await expect(dialog).toBeVisible({ timeout: 3_000 })
    await expect(dialog).toHaveScreenshot('workspace-create-file-dialog.png', {
      ...SHOT_OPTS,
    })
    await workspace.keyboard.press('Escape')
    await expect(dialog).toBeHidden({ timeout: 2_000 })
  })
})