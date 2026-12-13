/**
 * InkMind 现代化工作台 - 全面 E2E 测试
 *
 * 覆盖: 小说列表、工作空间、侧边栏、编辑器、AI 面板、键盘快捷键
 */
import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS, seedOutlineFile } from './helpers/workspace'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

test.describe.configure({ mode: 'serial' })
test.setTimeout(30_000)

test.describe('InkMind 现代化工作台', () => {
  let session: ElectronSession
  let workspace: Page
  // serial 模式下各用例共享同一小说实体：名称统一提取，路径统一经 novelDir 拼接
  const NOVEL_NAME = '现代化测试小说'

  test.beforeAll(async () => {
    session = await launchElectronSession('modern-workspace')
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  // ==================== 基础安全 ====================

  test('TC-01: Electron 启动成功，contextBridge 白名单安全', async () => {
    const mainState = await session.app.evaluate(async ({ app, BrowserWindow }) => ({
      ready: app.isReady(),
      packaged: app.isPackaged,
      windowCount: BrowserWindow.getAllWindows().length,
    }))
    expect(mainState.ready).toBe(true)
    expect(mainState.packaged).toBe(false)
    expect(mainState.windowCount).toBeGreaterThan(0)

    const rendererState = await session.page.evaluate(() => {
      // 泄漏探测需绕过类型系统：检测 window 上不应存在的 Node 全局（require/ipcRenderer/process）
      const api = window.inkmind as unknown as Record<string, unknown>
      return {
        namespaces: ['workspace', 'editor', 'agent', 'status', 'settings'].every(name => Boolean(api[name])),
        hasRequire: Reflect.get(window, 'require') !== undefined,
        hasIpcRenderer: Reflect.get(window, 'ipcRenderer') !== undefined,
        hasProcess: Reflect.get(window, 'process') !== undefined,
      }
    })
    expect(rendererState.namespaces).toBe(true)
    expect(rendererState.hasRequire).toBe(false)
    expect(rendererState.hasIpcRenderer).toBe(false)
    expect(rendererState.hasProcess).toBe(false)
  })

  // ==================== 小说列表 ====================

  test('TC-02: 小说列表页正常加载', async () => {
    // 列表页结构：页面标题渲染
    await expect(session.page.locator('.novel-list-view .page-intro h1')).toHaveText('我的小说')
    // 加载必须收敛到确定状态之一：小说卡片 / 空态 / 工作空间设置引导（引导页也是合法首屏）
    const settled = session.page.locator('.novel-card').first()
      .or(session.page.locator('.novel-empty-state'))
      .or(session.page.locator('.workspace-guide'))
    await expect(settled).toBeVisible({ timeout: 10_000 })
  })

  test('TC-03: 创建小说并在列表中显示', async () => {
    // 文件级 30s 预算只覆盖列表与工作台断言；本用例含建书收敛，
    // 预算须按 helpers/workspace 的建书型作用域口径（NOVEL_SETUP_TIMEOUT_MS）
    test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)
    await createNovelViaUI(session.page, NOVEL_NAME)
    // 新契约：初始目录为空；TC-07/08/09 依赖的总纲文档由测试在打开工作台前落盘
    await seedOutlineFile(session, NOVEL_NAME)
    expect(existsSync(novelDir(session, NOVEL_NAME))).toBe(true)

    const card = session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME })
    await expect(card).toBeVisible()
  })

  // ==================== 工作空间布局 ====================

  test('TC-04: 打开小说工作空间，验证现代布局结构', async () => {
    // 前提：点击「打开」必然新建独立 BrowserWindow（当前架构为每小说一窗；若未来改为同窗路由需同步调整）
    const opened = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
    workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible()

    // 验证核心布局结构存在
    await expect(workspace.locator('.workspace-topbar')).toBeVisible()
    await expect(workspace.locator('.workspace-sidebar')).toBeVisible()
    await expect(workspace.locator('.workspace-center')).toBeVisible()
  })

  test('TC-05: 侧边栏包含分区导航按钮', async () => {
    const sidebar = workspace.locator('.workspace-sidebar')
    await expect(sidebar.locator('.section-btn').filter({ hasText: '设计' })).toBeVisible()
    await expect(sidebar.locator('.section-btn').filter({ hasText: '总纲' })).toBeVisible()
    await expect(sidebar.locator('.section-btn').filter({ hasText: '正文' })).toBeVisible()
  })

  test('TC-06: 侧边栏文件树节点可见', async () => {
    const sidebar = workspace.locator('.workspace-sidebar')
    await expect(sidebar.locator('.file-tree-node').first()).toBeVisible({ timeout: 10_000 })
  })

  // ==================== 编辑器 ====================

  test('TC-07: 点击分区导航和文件打开编辑器', async () => {
    const sidebar = workspace.locator('.workspace-sidebar')
    // 点击 "总纲" 分区按钮
    await sidebar.locator('.section-btn').filter({ hasText: '总纲' }).click()

    // 等待文件节点渲染后再点击（替代固定等待，依赖 Playwright 自动等待）
    const fileNode = sidebar.locator('.file-tree-node').filter({ hasText: '00-总纲' }).first()
    await expect(fileNode).toBeVisible({ timeout: 10_000 })
    await fileNode.click()

    // 验证编辑器出现
    const editor = workspace.locator('.canvas-codemirror')
    await expect(editor).toBeVisible({ timeout: 10_000 })
  })

  test('TC-08: 编辑器内容编辑和自动保存', async () => {
    const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    await editor.fill('现代化测试自动保存内容')
    await expect.poll(() =>
      readFile(join(novelDir(session, NOVEL_NAME), '总纲', '00-总纲.md'), 'utf-8')
    ).toContain('现代化测试自动保存内容')
    // 磁盘先落盘、渲染层回执后到：等保存状态收口再进入下一条编辑，
    // 否则下一条会在上一条的保存回执/文件事件仍在途时进入 dirty，出现「外部更新」假分叉横幅
    await expect(workspace.locator('.save-indicator')).toHaveText('已保存')
  })

  // ==================== 键盘快捷键 ====================

  test('TC-09: Ctrl+S 手动保存', async () => {
    const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    await editor.focus()
    await editor.fill('快捷键保存测试')
    // 编辑后标签页进入未保存态（dirty 圆点），自动保存防抖为 300ms
    const dirtyDot = workspace.locator('.file-tab.active .file-tab-dot')
    const indicator = workspace.locator('.save-indicator')
    // 对照分支：按键前圆点必须可见（若自动保存已先行清除，此断言显式失败而非恒真）
    await expect(dirtyDot).toBeVisible()
    await expect(indicator).toHaveText('待保存')
    // Ctrl+S 同步把状态置为 saving；指示灯 saving 态在快盘上仅存活数十毫秒，轮询断言会漏采。
    // 改为页内 MutationObserver 记录 class 迁移时间戳：saving 必须出现在按键后 200ms 内——
    // 仅防抖路径在按键后约 300ms 才进 saving，判别力保留
    const pressAt = await workspace.evaluate(() => {
      const w = window as unknown as { __saveIndicatorLog: Array<{ t: number; cls: string }> }
      w.__saveIndicatorLog = []
      const el = document.querySelector('.save-indicator')
      if (!el) throw new Error('save-indicator 缺失')
      new MutationObserver(() => w.__saveIndicatorLog.push({ t: performance.now(), cls: el.className })).observe(el, { attributes: true, attributeFilter: ['class'] })
      return performance.now()
    })
    await workspace.keyboard.press('Control+s')
    await expect(dirtyDot).not.toBeVisible({ timeout: 5_000 })
    const savingDelay = await workspace.evaluate(press => {
      const w = window as unknown as { __saveIndicatorLog: Array<{ t: number; cls: string }> }
      const entry = w.__saveIndicatorLog.find(item => item.cls.includes('is-saving'))
      return entry ? entry.t - press : -1
    }, pressAt)
    expect(savingDelay).toBeGreaterThanOrEqual(0)
    expect(savingDelay).toBeLessThan(200)
    await expect.poll(() =>
      readFile(join(novelDir(session, NOVEL_NAME), '总纲', '00-总纲.md'), 'utf-8')
    ).toContain('快捷键保存测试')
  })

  test('TC-10: Ctrl+Shift+B 切换侧边栏', async () => {
    const sidebar = workspace.locator('.workspace-sidebar')
    await expect(sidebar).toHaveClass(/open/)
    await workspace.keyboard.press('Control+Shift+b')
    await expect(sidebar).not.toHaveClass(/open/)
    // 收起后贴左缘的图标轨是展开入口：点击即恢复展开，图标轨随之消失
    const leftRail = workspace.locator('.collapsed-rail--left')
    await expect(leftRail).toBeVisible()
    // 图标轨契约：定宽窄带（EditorLayout `.collapsed-rail` flex-basis var(--ink-rail-w)=48px 含 1px 分隔边线），
    // 不会撑成常规面板宽度；留 8px 余量吸收设备像素取整，不把断言绑死在定宽值上
    expect((await leftRail.boundingBox())!.width).toBeLessThanOrEqual(56)
    await leftRail.click()
    await expect(sidebar).toHaveClass(/open/)
    await expect(leftRail).toHaveCount(0)
  })

  test('TC-11: Ctrl+J 切换 AI 面板', async () => {
    const panel = workspace.locator('.workspace-panel')
    // 状态隔离：前序用例可能已打开面板，先确保初始为关闭态
    const cls = await panel.getAttribute('class')
    if (cls?.includes('open')) await workspace.keyboard.press('Control+j')
    await expect(panel).not.toHaveClass(/open/)
    const rightRail = workspace.locator('.collapsed-rail--right')
    await expect(rightRail).toBeVisible()
    await rightRail.click()
    await expect(panel).toHaveClass(/open/)
    await expect(rightRail).toHaveCount(0)
    await workspace.keyboard.press('Control+j')
    await expect(panel).not.toHaveClass(/open/)
  })

  // ==================== AI 面板 ====================

  test('TC-12: AI 面板按钮打开面板', async () => {
    const aiBtn = workspace.getByRole('button', { name: 'AI 助手' })
    await aiBtn.click()
    await expect(workspace.locator('.workspace-panel')).toHaveClass(/open/)
    await expect(workspace.locator('.chat-panel-title')).toHaveText('AI 助手')
  })

  // ==================== 侧边栏搜索 ====================

  test('TC-13: 侧边栏搜索过滤文件', async () => {
    const sidebar = workspace.locator('.workspace-sidebar')
    const searchInput = sidebar.locator('.sidebar-search input')
    await searchInput.fill('总纲')
    // 过滤生效：不含搜索词的节点（如 AGENTS.md）被移除
    await expect(sidebar.locator('.file-tree-node').filter({ hasText: 'AGENTS.md' })).toHaveCount(0)
    // 剩余可见节点名称均包含搜索词
    const names = await sidebar.locator('.file-tree-node .file-tree-name').allTextContents()
    expect(names.length).toBeGreaterThan(0)
    expect(names.every(name => name.includes('总纲'))).toBe(true)
    // 清空后完整目录树恢复
    await searchInput.clear()
    await expect(sidebar.locator('.file-tree-node').filter({ hasText: 'AGENTS.md' })).toBeVisible()
  })

  // ==================== 返回列表 ====================

  test('TC-14: 返回小说列表按钮正常工作', async () => {
    // 语义定位（title 即可访问名）：不依赖顶栏按钮 DOM 顺序
    const backBtn = workspace.getByRole('button', { name: '返回列表' })
    await backBtn.click()
    // 可观察效果 = 单例列表窗口获得焦点（showListWindow 不关闭工作台窗口，窗口数不变；
    // 列表页 main 元素恒可见，原断言恒真无鉴别力）。OS 焦点在 CI/无头环境可能不可用
    // （同 01-workspace SC3-001 的取舍）：不可用时降级为列表窗口存活断言并留痕
    const probe = () => session.app.evaluate(({ BrowserWindow }) => {
      const list = BrowserWindow.getAllWindows().find(w => w.getTitle().includes('小说列表'))
      if (!list || list.isDestroyed()) return 'list-missing'
      const focused = BrowserWindow.getFocusedWindow()
      if (focused === null) return 'focus-unavailable'
      return focused.id === list.id ? 'list-focused' : 'other-focused'
    })
    // 轮询等待 focus() 经主进程异步落地（终态：list-focused / focus-unavailable）
    let state = await probe()
    for (let i = 0; i < 25 && state === 'other-focused'; i++) {
      await session.page.waitForTimeout(200)
      state = await probe()
    }
    expect(state, '点击返回列表后列表窗口应存活').not.toBe('list-missing')
    if (state === 'focus-unavailable') {
      test.info().annotations.push({ type: 'skip-reason', description: 'OS 焦点不可用（CI/无头环境），降级为列表窗口存活断言' })
    } else {
      expect(state).toBe('list-focused')
    }
  })
})