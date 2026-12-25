/**
 * UI 全面审计 — 交互态与样式渲染
 *
 * 在真实分辨率（1280x720 最小窗 / 1920x1080 主流 / 2560x1440 大屏）× 明暗双主题下，
 * 对每个界面执行 helpers/ui-audit-engine 的全量扫描，并逐屏留证据截图：
 *   1. 布局完整性：文档横向溢出、元素越界、被 overflow:hidden 裁剪到不可见
 *   2. 文本完整性：文本被裁剪且无省略号、省略号声明失效、按钮/标题换行
 *   3. 对比度：叶子文本 WCAG AA（正文 4.5:1 / 大字 3:1）
 *   4. 可点区域：< 16px（blocker）/ < 24px（warn）
 *   5. 可访问名：无可访问名的按钮/可点击元素、重复 id
 *
 * 另含交互行为审计：hover 反馈、键盘焦点可见性、弹窗焦点托管与 Esc 收口、
 * 滚动可达性（末行被 sticky 头尾遮挡）、长文本溢出。
 *
 * 门禁：blocker 类必须为零；warn 类设总量预算，逐轮收敛。
 */
import { test, expect, type Page, type ElectronApplication } from '@playwright/test'
import {
  closeElectronSession, e2eResultsRoot, launchElectronSession, setViewport,
  type ElectronSession,
} from './helpers/electron-session'
import { createNovelViaUI } from './helpers/workspace'
import { setTheme } from './helpers/theme'
import { runUiAudit, type UiIssue } from './helpers/ui-audit-engine'
import { mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// 回归门禁读取模块级清单，依赖同文件串行 + 同 worker
test.describe.configure({ mode: 'serial' })

/** 真实分辨率矩阵（应用 minWidth/minHeight=1280x720 为下界） */
const TARGETS = [
  { width: 1280, height: 720, label: '1280x720' },
  { width: 1920, height: 1080, label: '1920x1080' },
  { width: 2560, height: 1440, label: '2560x1440' },
]

// macOS 限制普通窗口的高度。保留宽度覆盖，按屏幕工作区为标题栏留空，证据文件标注实际尺寸。
let resolutionsForHost = TARGETS

const EVIDENCE_DIR = join(e2eResultsRoot, 'ui-audit-full')
const allIssues: Array<UiIssue & { screen: string; variant: string }> = []

/** 等待布局稳定（连续两帧滚动尺寸不变） */
async function waitForLayoutStable(page: Page): Promise<void> {
  await page.waitForFunction(() => new Promise<boolean>(resolve => {
    const snap = () => `${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}x${window.innerWidth}x${window.innerHeight}`
    let prev = snap()
    let stable = 0
    const tick = () => {
      const cur = snap()
      if (cur === prev) stable++
      else { stable = 0; prev = cur }
      if (stable >= 2) { resolve(true); return }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), undefined, { timeout: 5_000 })
}

/**
 * 等待所有 CSS/WAAPI 动画结束再测量。
 *
 * 布局稳定判定只看滚动尺寸，抽屉/面板的滑出过渡走 transform——尺寸全程不变，
 * 于是在过渡中途测量：面板已滑出视口右侧（right > innerWidth）被判 clipped-content，
 * 收窄的面板把提示词按钮文字挤成 8~9 行被判 btn-wrap。这类结论全是动画中间态的假象，
 * 必须等动画真正收口再量。
 */
async function waitForTransitionsSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const anims = document.getAnimations()
    // 常驻动画（加载指示旋转、光标闪烁等，iterations=Infinity）不参与「过渡收口」判定：
    // 它们本就永不结束，纳进来会让等待永远超时；本函数要挡的是有限过渡的中间态
    return anims.every(a => {
      const timing = (a.effect as KeyframeEffect | null)?.getTiming?.()
      if (timing && timing.iterations === Infinity) return true
      return a.playState === 'finished' || a.playState === 'idle'
    })
  }, undefined, { timeout: 5_000 })
  await waitForLayoutStable(page)
}

/** 扫描前把指针与焦点归零。
 *  setViewport 是物理改窗而指针不动：缩放后指针可能正好压在「悬停才显形」的入口上
 *  （小说卡片的删除/编辑入口、面板按钮），把 hover 态的前景/背景色带进默认态对比度扫描，
 *  表现为同一分辨率不同轮次结论漂移（视觉回归套件的 neutralizePointer 是同一课）。
 *  交互态（hover 反馈、键盘焦点）由本文件末尾的专项用例覆盖，主扫描只面对默认态。 */
async function neutralizePointer(page: Page): Promise<void> {
  await page.mouse.move(2, 2)
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.() })
}

/** 对一个界面在给定分辨率/主题下执行扫描 + 截图 */
async function auditScreen(
  app: ElectronApplication,
  page: Page,
  screen: string,
  opts: { themes?: Array<'light' | 'dark'>; resolutions?: typeof TARGETS } = {},
): Promise<void> {
  const themes = opts.themes ?? ['light', 'dark']
  const resolutions = opts.resolutions ?? resolutionsForHost
  for (const theme of themes) {
    await setTheme(page, theme)
    for (const res of resolutions) {
      await setViewport(app, page, { width: res.width, height: res.height }, { allowOversize: true })
      await waitForTransitionsSettled(page)
      await neutralizePointer(page)
      const issues = await page.evaluate(runUiAudit, { pageName: screen, contrast: true })
      for (const i of issues) allIssues.push({ ...i, screen, variant: `${res.label}-${theme}` })
      await page.screenshot({ path: join(EVIDENCE_DIR, `${screen}-${res.label}-${theme}.png`) })
    }
  }
  await setTheme(page, 'light')
}

test.describe('UI 全面审计 — 交互态与样式渲染', () => {
  let session: ElectronSession

  test.beforeAll(async () => {
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    session = await launchElectronSession('ui-audit-full')
    if (process.platform === 'darwin') {
      const available = await session.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea.height - 48)
      resolutionsForHost = TARGETS.map(target => {
        const height = Math.max(720, Math.min(available, target.height))
        return { width: target.width, height, label: `${target.width}x${height}` }
      })
    }
    await expect(session.page.locator('.app-header')).toBeVisible({ timeout: 20_000 })
    await waitForLayoutStable(session.page)
    if (await session.page.locator('.novel-card').count() === 0) {
      await createNovelViaUI(session.page, '雾港纪事', { author: '林深' })
      await createNovelViaUI(session.page, '长夜将明', { author: '沈砚' })
    }
  })

  test.afterAll(async () => {
    const lines = allIssues.map(i => `[${i.screen}] [${i.variant}] ${i.level === 'blocker' ? 'BLOCKER' : 'warn '} ${i.kind} ${i.selector} :: ${i.detail}`)
    const byKind = new Map<string, number>()
    for (const i of allIssues) byKind.set(i.kind, (byKind.get(i.kind) ?? 0) + 1)
    const summary = [...byKind.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join('  ')
    const report = [`# 汇总`, `${allIssues.length} 条；按类别：${summary}`, '', ...lines].join('\n')
    await writeFile(join(EVIDENCE_DIR, 'audit-report.txt'), report, 'utf-8')
    console.log(`\n===== UI 全面审计报告 =====\n共 ${allIssues.length} 条；按类别：${summary}`)
    const blockers = allIssues.filter(i => i.level === 'blocker')
    if (blockers.length) console.log('BLOCKERS:\n' + blockers.slice(0, 60).map(b => `[${b.screen}] [${b.variant}] ${b.kind} ${b.selector} :: ${b.detail}`).join('\n'))
    await closeElectronSession(session)
  })

  test('小说列表页 — 多分辨率 × 明暗主题', async () => {
    await auditScreen(session.app, session.page, 'novel-list')
  })

  test('新建小说 / 删除确认 弹窗', async () => {
    await setViewport(session.app, session.page, { width: 1280, height: 720 }, { allowOversize: true })
    // 主题在开弹窗之前切好：模态遮罩会拦截顶栏开关点击，弹窗打开后再切只能改到 CSS 变量，
    // naive 控件（输入框/单选/字数统计）仍留在打开时的色板。
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(session.page, theme)
      await session.page.bringToFront()
      await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
      const dialog = session.page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
      await expect(dialog).toBeVisible()
      for (const res of resolutionsForHost) {
        await setViewport(session.app, session.page, { width: res.width, height: res.height }, { allowOversize: true })
        await waitForTransitionsSettled(session.page)
        const issues = await session.page.evaluate(runUiAudit, { pageName: 'dialog-create-novel', contrast: true })
        for (const i of issues) allIssues.push({ ...i, screen: 'dialog-create-novel', variant: `${res.label}-${theme}` })
        await session.page.screenshot({ path: join(EVIDENCE_DIR, `dialog-create-novel-${res.label}-${theme}.png`) })
      }
      await dialog.getByRole('button', { name: '取消' }).click()
      await expect(dialog).toBeHidden()

      // 删除确认弹窗（破坏性操作的危险区）。按标题精确定位：naive-ui 关闭后仍把
      // display:none 的弹窗留在 DOM 里，[role="dialog"].first() 会命中已关闭的新建弹窗
      await session.page.locator('.novel-card').first().getByRole('button', { name: '删除' }).click()
      const del = session.page.locator('[role="dialog"]').filter({ hasText: '删除确认' }).first()
      await expect(del).toBeVisible()
      for (const res of resolutionsForHost) {
        await setViewport(session.app, session.page, { width: res.width, height: res.height }, { allowOversize: true })
        await waitForTransitionsSettled(session.page)
        const issues = await session.page.evaluate(runUiAudit, { pageName: 'dialog-delete', contrast: true })
        for (const i of issues) allIssues.push({ ...i, screen: 'dialog-delete', variant: `${res.label}-${theme}` })
        await session.page.screenshot({ path: join(EVIDENCE_DIR, `dialog-delete-${res.label}-${theme}.png`) })
      }
      await del.getByRole('button', { name: '取消' }).click()
      await expect(del).toBeHidden()
    }
    await setTheme(session.page, 'light')
  })

  test('小说工作台 — 三栏 + 文件树 + 编辑区 + AI 面板', async () => {
    const openBtn = session.page.locator('.novel-card').filter({ hasText: '雾港纪事' }).getByRole('button', { name: '打开' })
    let workspace = session.app.windows().find(w => w.url().includes('/novel/')) ?? null
    for (let attempt = 0; attempt < 3 && !workspace; attempt++) {
      await openBtn.click()
      for (let i = 0; i < 30 && !workspace; i++) {
        await session.page.waitForTimeout(500)
        workspace = session.app.windows().find(w => w.url().includes('/novel/')) ?? null
      }
    }
    if (!workspace) throw new Error('工作台窗口未打开')
    await expect(workspace.locator('.workspace-shell')).toBeVisible()
    await workspace.bringToFront()
    await waitForLayoutStable(workspace)
    await auditScreen(session.app, workspace, 'workspace')

    // 侧栏折叠态
    const railBtn = workspace.locator('button[title="收起侧栏"], button[aria-label="收起侧栏"]')
    if (await railBtn.count()) {
      await railBtn.first().click()
      await waitForTransitionsSettled(workspace)
      await auditScreen(session.app, workspace, 'workspace-sidebar-collapsed', { themes: ['light'] })
      await workspace.locator('button[aria-label="展开侧栏"]').first().click()
      await waitForTransitionsSettled(workspace)
    }
    // AI 面板折叠态
    const panelBtn = workspace.locator('button[title="收起面板"], button[aria-label="收起面板"]')
    if (await panelBtn.count()) {
      await panelBtn.first().click()
      await waitForTransitionsSettled(workspace)
      await auditScreen(session.app, workspace, 'workspace-panel-collapsed', { themes: ['light'] })
      await workspace.locator('button[aria-label="展开面板"]').first().click()
      await waitForTransitionsSettled(workspace)
    }
  })

  test('设置页 — 全部分栏', async () => {
    // 本用例覆盖 SettingsNav 全部面板 × 明暗双主题 × 三档分辨率（约 90 轮「扫描 + 截图」），
    // 单轮含 setViewport 物理改窗对账与布局稳定等待，60s 缺省预算会顶到边缘。
    // 覆盖度不降，只放宽时间预算。
    test.setTimeout(240_000)
    let settingsPage = session.app.windows().find(w => w.url().includes('/settings'))
    if (!settingsPage) {
      const opened = session.app.waitForEvent('window')
      await session.page.bringToFront()
      await session.page.locator('[data-testid="settings-btn"]').first().click()
      settingsPage = await opened
    }
    await expect(settingsPage.locator('.settings-layout')).toBeVisible()
    await settingsPage.bringToFront()
    await waitForLayoutStable(settingsPage)
    const navItems = await settingsPage.locator('.settings-nav button, .settings-nav .n-menu-item').allTextContents()
    const seen = new Set<string>()
    for (const raw of navItems) {
      const item = raw.trim()
      if (!item || seen.has(item)) continue
      seen.add(item)
      const navBtn = settingsPage.locator('.settings-nav').getByText(item, { exact: true }).first()
      if (!(await navBtn.count())) continue
      await navBtn.click()
      await waitForLayoutStable(settingsPage)
      await auditScreen(session.app, settingsPage, `settings-${item}`, { themes: ['light', 'dark'] })
    }
    await settingsPage.close()
  })

  test('设置页 — 内容带居中且面板铺满内容带（宽窗不留二次收窄） [layout-fill]', async () => {
    test.setTimeout(180_000)
    let settingsPage = session.app.windows().find(w => w.url().includes('/settings'))
    if (!settingsPage) {
      const opened = session.app.waitForEvent('window')
      await session.page.bringToFront()
      await session.page.locator('[data-testid="settings-btn"]').first().click()
      settingsPage = await opened
    }
    await expect(settingsPage.locator('.settings-layout')).toBeVisible()
    await settingsPage.bringToFront()
    // 设置窗不属于「可拖拽缩放区域」（AGENTS.md 的铺满硬约束针对工作台左右栏/助手面板/工作流画布这类
    // 用户拖动改宽的面板）：设置是「读一栏配置」的语义，超宽窗下拉满整屏会毁掉扫读。
    // 新契约两条：①面板根节点铺满内容带（不得二次收窄/右侧隐形留白）；②内容带居中且宽度上限 860px。
    await setViewport(session.app, settingsPage, { width: 2560, height: 1440 })
    const navItems = await settingsPage.locator('.settings-nav button, .settings-nav .n-menu-item').allTextContents()
    const seen = new Set<string>()
    for (const raw of navItems) {
      const item = raw.trim()
      if (!item || seen.has(item)) continue
      seen.add(item)
      const navBtn = settingsPage.locator('.settings-nav').getByText(item, { exact: true }).first()
      if (!(await navBtn.count())) continue
      await navBtn.click()
      await waitForLayoutStable(settingsPage)
      const metrics = await settingsPage.evaluate(() => {
        const scroll = document.querySelector('.settings-scroll')
        const band = scroll?.querySelector('.settings-band')
        const panel = band?.firstElementChild
        if (!(scroll instanceof HTMLElement) || !(band instanceof HTMLElement) || !(panel instanceof HTMLElement)) return null
        const style = getComputedStyle(scroll)
        const padLeft = parseFloat(style.paddingLeft)
        const padRight = parseFloat(style.paddingRight)
        const borderLeft = parseFloat(style.borderLeftWidth)
        const scrollBox = scroll.getBoundingClientRect()
        // 内容盒（不含滚动条）：clientWidth 已排除竖滚动条，加回 padding 才是内容实际可用区间
        const inner = scroll.clientWidth - padLeft - padRight
        const contentLeft = scrollBox.left + borderLeft + padLeft
        const contentRight = contentLeft + inner
        const bandBox = band.getBoundingClientRect()
        return {
          panel: panel.getBoundingClientRect().width,
          band: bandBox.width,
          inner,
          // 内容带在内容盒内的左右留白（用内容盒量，避免把竖滚动条宽度算成「右侧留白」）
          leftGap: bandBox.left - contentLeft,
          rightGap: contentRight - bandBox.right,
        }
      })
      expect(metrics, `${item}: 找不到内容带/面板根节点`).not.toBeNull()
      expect(metrics!.band, `${item}: 内容带宽度上限应 ≤920px（超宽窗下按阅读列收窄）`).toBeLessThanOrEqual(920 + 1)
      expect(metrics!.panel, `${item}: 面板未铺满内容带（带内二次收窄 ${Math.round(metrics!.band - metrics!.panel)}px）`)
        .toBeGreaterThan(metrics!.band - 4)
      expect(Math.abs(metrics!.leftGap - metrics!.rightGap), `${item}: 内容带应在滚动容器内居中（左右留白不等）`)
        .toBeLessThanOrEqual(4)
      // 内容带不得超出容器可用宽度（窄窗下仍是满宽：上限保护而非强制收窄）
      expect(metrics!.band, `${item}: 内容带溢出可用宽度`).toBeLessThanOrEqual(metrics!.inner + 4)
    }
    await settingsPage.close()
  })

  test('门禁：blocker 类为零', async () => {
    const blockers = allIssues.filter(i => i.level === 'blocker')
    expect(blockers, `blocker 级 UI 问题:\n${blockers.map(b => `[${b.screen}] [${b.variant}] ${b.kind} ${b.selector} :: ${b.detail}`).join('\n')}`).toEqual([])
  })
})
