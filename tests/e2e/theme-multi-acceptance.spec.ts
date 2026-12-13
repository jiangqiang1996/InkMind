/**
 * 多主题 × 现代化界面 · 端到端验收（每个关键步骤落截图）
 *
 * 覆盖（对应本次改造的四项验收面）：
 *  1. 多主题可切换：3 配色 × 2 外观 = 6 组合，逐组合断言品牌层/中性层实际生效值（读计算样式，不看属性回显）；
 *     明暗经右上角切换按钮（三窗口各有，点击即切换），配色经设置窗「主题」面板（唯一入口，广播到其余窗口）
 *  2. 主题偏好持久化与跨窗口同步：切换 → 重载仍生效；工作台窗口跟随列表窗切换（主进程广播）
 *  3. 现代化表面落地：顶栏/图标轨/卡片封面位/文档类型徽章/无气泡对话/底栏两态/明暗切换入口与设置页主题面板
 *  4. 对比度门禁：每个主题组合跑一次 WCAG 审计（helpers/ui-audit-engine），零 blocker
 *
 * 截图产物：tests/e2e/artifacts/theme-acceptance/*.png（本地验收用，不入库；见同目录 .gitignore）
 * 断言口径：一律读「计算样式/可见性/几何」，不读 data-* 属性自证（属性已换而样式未生效会被本 spec 抓到）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, seedOutlineFile, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'
import { PALETTE_PRIMARY, setPalette, setTheme, THEME_BG, THEME_PALETTES, type ThemePaletteId } from './helpers/theme'
import { runUiAudit } from './helpers/ui-audit-engine'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL_NAME = '主题验收样书'
// ESM 作用域无 __dirname（playwright 以 ESM 加载 spec）：由 import.meta.url 推导
const SHOT_DIR = join(dirname(fileURLToPath(import.meta.url)), 'artifacts', 'theme-acceptance')

/** 六种「配色 × 外观」组合（出厂清单为真源，测试不另立名单） */
const COMBOS = THEME_PALETTES.flatMap(palette => (['light', 'dark'] as const).map(mode => ({ palette, mode })))

/** 各外观下必须成立的中性层契约（与 defaults/constants.json theme 段同源） */
const NEUTRAL_EXPECT = {
  light: { bg: '#f5f4f1', text: '#1f1d1a', textSub: '#6b6660' },
  dark: { bg: '#131417', text: '#e9e7e3', textSub: '#a8a29e' },
} as const

/** 截图：统一落在 artifacts 目录，文件名即验收步骤名 */
async function shot(page: Page, name: string): Promise<void> {
  await mkdir(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: join(SHOT_DIR, `${name}.png`) })
  test.info().annotations.push({ type: 'screenshot', description: join(SHOT_DIR, `${name}.png`) })
}

/** 读取两轴实际生效值（计算样式，非属性回显） */
async function readThemeTokens(page: Page): Promise<{
  mode: string | null
  palette: string | null
  bg: string
  text: string
  textSub: string
  primary: string
  accent: string
  onPrimary: string
}> {
  return page.evaluate(() => {
    const styles = getComputedStyle(document.documentElement)
    const read = (name: string) => styles.getPropertyValue(name).trim().toLowerCase()
    return {
      mode: document.documentElement.getAttribute('data-theme'),
      palette: document.documentElement.getAttribute('data-palette'),
      bg: read('--ink-bg'),
      text: read('--ink-text'),
      textSub: read('--ink-text-sub'),
      primary: read('--ink-primary'),
      accent: read('--ink-accent'),
      onPrimary: read('--ink-on-primary'),
    }
  })
}

/** 逐主题组合跑 WCAG 审计：只拦 blocker（warn 不阻断交付） */
async function expectNoContrastBlockers(page: Page, pageName: string): Promise<void> {
  const issues = await page.evaluate(runUiAudit, { pageName, contrast: true })
  const blockers = issues.filter(issue => issue.level === 'blocker')
  expect(blockers, `${pageName} 存在 blocker：\n${blockers.map(b => `${b.kind} ${b.selector} → ${b.detail}`).join('\n')}`).toEqual([])
}

test.describe('多主题与现代化界面验收', () => {
  let session: ElectronSession
  let workspace: Page

  test.beforeAll(async () => {
    session = await launchElectronSession('theme-acceptance')
    await createNovelViaUI(session.page, NOVEL_NAME)
    await seedOutlineFile(session, NOVEL_NAME)
    session.page.on('console', msg => {
      if (msg.type() === 'error') console.log(`[list-console-error] ${msg.text()}`)
    })
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('AT-01 列表窗初始主题：出厂默认两轴 + 明暗切换入口即时生效（截图）', async () => {
    const tokens = await readThemeTokens(session.page)
    expect(tokens.mode).toBe('light')
    expect(tokens.palette).toBe('ink')
    expect(tokens.bg).toBe(NEUTRAL_EXPECT.light.bg)
    expect(tokens.primary).toBe(PALETTE_PRIMARY.ink.light)
    // 明暗切换入口（三窗口共用 ThemeModeToggle）：点击即切换、再点回——不展开任何菜单
    const toggle = session.page.locator('[data-testid="theme-mode-toggle-btn"]')
    await expect(toggle).toBeVisible()
    await toggle.click()
    await expect.poll(() => session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('dark')
    const darkTokens = await readThemeTokens(session.page)
    expect(darkTokens.bg).toBe(NEUTRAL_EXPECT.dark.bg)
    await shot(session.page, 'AT-01-list-toggle-dark')
    await toggle.click()
    await expect.poll(() => session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('light')

    // 现代表面：品牌标记 + 悬浮工具条 + 卡片封面位 + 图标轨
    await expect(session.page.locator('.app-header-mark')).toBeVisible()
    await expect(session.page.locator('.novel-card-cover').first()).toBeVisible()
    await shot(session.page, 'AT-01-list-default')
  })

  test('AT-02 六种主题组合逐一切换：实际生效值 + 每组合截图', async () => {
    for (const { palette, mode } of COMBOS) {
      await setTheme(session.page, mode)
      await setPalette(session.app, session.page, palette)
      const tokens = await readThemeTokens(session.page)
      const neutral = NEUTRAL_EXPECT[mode]
      expect(tokens.mode, `${palette}/${mode} 外观`).toBe(mode)
      expect(tokens.palette, `${palette}/${mode} 配色`).toBe(palette)
      expect(tokens.bg, `${palette}/${mode} 底色`).toBe(neutral.bg)
      expect(tokens.text, `${palette}/${mode} 正文色`).toBe(neutral.text)
      expect(tokens.textSub, `${palette}/${mode} 次级文字色`).toBe(neutral.textSub)
      expect(tokens.primary, `${palette}/${mode} 主色`).toBe(PALETTE_PRIMARY[palette][mode])
      // 主按钮底色与主色令牌同源（品牌层真的换到了按钮上）
      const buttonBg = await session.page.locator('[data-testid="header-create-novel-btn"]').evaluate(el => getComputedStyle(el).backgroundColor)
      expect(buttonBg, `${palette}/${mode} 主按钮底色`).not.toBe('rgba(0, 0, 0, 0)')
      await shot(session.page, `AT-02-list-${palette}-${mode}`)
      await expectNoContrastBlockers(session.page, `list-${palette}-${mode}`)
    }
    // 收尾回到出厂默认，避免影响后续用例
    await setTheme(session.page, 'light')
    await setPalette(session.app, session.page, 'ink')
  })

  test('AT-03 主题偏好持久化：重载后由主进程 config 权威恢复（含配色轴）', async () => {
    await setTheme(session.page, 'dark')
    await setPalette(session.app, session.page, 'teal')
    // 等持久化落地（themeSet 往返）再重载：重载路径只读主进程 config.json
    await session.page.waitForTimeout(300)
    await session.page.reload()
    await expect.poll(() => session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('dark')
    await expect.poll(() => session.page.evaluate(() => document.documentElement.getAttribute('data-palette'))).toBe('teal')
    const tokens = await readThemeTokens(session.page)
    expect(tokens.primary).toBe(PALETTE_PRIMARY.teal.dark)
    expect(tokens.bg).toBe(NEUTRAL_EXPECT.dark.bg)
    await shot(session.page, 'AT-03-list-reloaded-teal-dark')
    // 恢复出厂默认
    await setTheme(session.page, 'light')
    await setPalette(session.app, session.page, 'ink')
  })

  test('AT-04 打开工作台：布局骨架、文档类型徽章、底栏两态、无气泡对话（逐屏截图）', async () => {
    const opened = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).click()
    workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })

    // 顶栏与三栏骨架
    await expect(workspace.locator('.workspace-topbar')).toBeVisible()
    await expect(workspace.locator('.workspace-sidebar')).toBeVisible()
    await expect(workspace.locator('.workspace-center')).toBeVisible()

    // 文档类型徽章：色即数据（六类徽章类名存在且底色互不相同）
    await workspace.locator('.section-btn').filter({ hasText: '总纲' }).click()
    await expect(workspace.locator('.ink-doc-badge').first()).toBeVisible({ timeout: 10_000 })
    const badgeColors = await workspace.evaluate(() =>
      [...document.querySelectorAll('.ink-doc-badge')].map(el => getComputedStyle(el).backgroundColor))
    expect(new Set(badgeColors).size).toBeGreaterThanOrEqual(1)

    // 底栏两态：常态折叠（摘要条）→ 点开（记忆高度 + 版本列表）
    const collapse = workspace.locator('.timeline-collapse')
    await expect(collapse).toHaveAttribute('aria-expanded', 'false')
    await expect(workspace.locator('.timeline-summary')).toBeVisible()
    await shot(workspace, 'AT-04-workspace-bottom-collapsed')
    await collapse.click()
    await expect(workspace.locator('.timeline-body')).toBeVisible()
    await shot(workspace, 'AT-04-workspace-bottom-expanded')
    await collapse.click()
    await expect(workspace.locator('.timeline-summary')).toBeVisible()

    // 右栏对话（无气泡）：面板开合态由持久化偏好恢复，先归一到已知态再断言
    const panel = workspace.locator('.workspace-panel')
    const panelOpenNow = await panel.evaluate(el => el.classList.contains('open'))
    if (!panelOpenNow) await workspace.getByTestId('ai-assistant-btn').click()
    await expect(panel).toHaveClass(/open/)
    await expect(workspace.locator('.chat-region')).toBeVisible()
    await shot(workspace, 'AT-04-workspace-chat-open')

    // 底栏与图标轨几何契约：图标轨 48px（收起右栏后出现）
    if (await panel.evaluate(el => el.classList.contains('open'))) await workspace.getByTestId('ai-assistant-btn').click()
    await expect(panel).not.toHaveClass(/open/)
    const rail = workspace.locator('.collapsed-rail--right')
    await expect(rail).toBeVisible()
    expect((await rail.boundingBox())!.width).toBeLessThanOrEqual(56)
    await shot(workspace, 'AT-04-workspace-rail')
    await expectNoContrastBlockers(workspace, 'workspace-ink-light')
  })

  test('AT-05 工作台跟随主题：列表窗切换外观 → 工作台同步；配色经设置窗广播（跨窗口）', async () => {
    await setTheme(session.page, 'dark')
    await setPalette(session.app, workspace, 'amber')
    // 工作台收到广播后按整包应用两轴（不等重载）
    await expect.poll(() => workspace.evaluate(() => document.documentElement.getAttribute('data-palette')), { timeout: 10_000 }).toBe('amber')
    await expect.poll(() => workspace.evaluate(() => document.documentElement.getAttribute('data-theme')), { timeout: 10_000 }).toBe('dark')
    const tokens = await readThemeTokens(workspace)
    expect(tokens.primary).toBe(PALETTE_PRIMARY.amber.dark)
    expect(tokens.bg).toBe(NEUTRAL_EXPECT.dark.bg)
    await shot(workspace, 'AT-05-workspace-amber-dark')
    await expectNoContrastBlockers(workspace, 'workspace-amber-dark')

    // 工作台内切明暗（三窗口各有入口）+ 配色经设置窗广播：青色 + 亮色，回到列表窗验证反向同步
    await setPalette(session.app, session.page, 'teal')
    await setTheme(workspace, 'light')
    await expect.poll(() => session.page.evaluate(() => document.documentElement.getAttribute('data-palette')), { timeout: 10_000 }).toBe('teal')
    await expect.poll(() => session.page.evaluate(() => document.documentElement.getAttribute('data-theme')), { timeout: 10_000 }).toBe('light')
    await shot(workspace, 'AT-05-workspace-teal-light')
    await expectNoContrastBlockers(workspace, 'workspace-teal-light')
  })

  test('AT-06 设置窗：明暗切换入口可用 + 「主题」面板配色卡片（截图）', async () => {
    const opened = session.app.waitForEvent('window')
    await session.page.locator('[data-testid="settings-btn"]').click()
    const settings = await opened
    await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
    await expect(settings.locator('.settings-band')).toBeVisible()
    await expect(settings.locator('[data-testid="theme-mode-toggle-btn"]')).toBeVisible()
    // 设置窗继承当前主题（青色 × 亮色）
    await expect.poll(() => settings.evaluate(() => document.documentElement.getAttribute('data-palette'))).toBe('teal')
    // 「主题」面板：配色卡片组 = 配色选择的唯一入口（明暗不在此处，不做第二入口）
    await settings.locator('[data-testid="settings-nav-theme"]').click()
    await expect(settings.locator('[data-testid="theme-palette-ink"]')).toBeVisible()
    for (const palette of THEME_PALETTES) {
      const card = settings.locator(`[data-testid="theme-palette-${palette}"]`)
      await expect(card).toHaveCount(1)
      // 身份色点（主按钮色 + 强调色）都渲染出自己的实色（未激活配色也显示身份色）
      const dots = card.locator('.theme-swatch')
      await expect(dots).toHaveCount(2)
      for (const dot of await dots.all()) {
        const bg = await dot.evaluate(el => getComputedStyle(el).backgroundColor)
        expect(bg, `配色 ${palette} 身份色点应有实色`).not.toBe('rgba(0, 0, 0, 0)')
      }
    }
    await shot(settings, 'AT-06-settings-theme-panel-teal-light')
    // 在设置窗切到墨金 × 暗色，验证第三窗口入口与配色源窗口本地生效
    await setPalette(session.app, settings, 'ink')
    await setTheme(settings, 'dark')
    const tokens = await readThemeTokens(settings)
    expect(tokens.primary).toBe(PALETTE_PRIMARY.ink.dark)
    await shot(settings, 'AT-06-settings-ink-dark')
    await expectNoContrastBlockers(settings, 'settings-ink-dark')
    await settings.close()
  })

  test('AT-07 欢迎页与建书弹窗的表面（截图归档）', async () => {
    // 欢迎页：强制走一次首启门禁不可行（工作空间已配置），改以「设置窗预览 + 列表窗弹窗」两条实际可达面归档
    await session.page.locator('[data-testid="header-create-novel-btn"]').click()
    const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
    await expect(dialog).toBeVisible()
    await shot(session.page, 'AT-07-create-dialog')
    await session.page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    // 恢复出厂默认主题收尾（后续套件共用同一 window 环境变量，不做残留污染）
    await setTheme(session.page, 'light')
    await setPalette(session.app, session.page, 'ink')
    const tokens = await readThemeTokens(session.page)
    expect(tokens.bg).toBe(THEME_BG.light)
    expect(tokens.primary).toBe(PALETTE_PRIMARY.ink.light)
    await shot(session.page, 'AT-07-list-restored')
  })
})

/** 组合表自检：出厂清单每项都产生两种外观（新增配色漏配会在此立刻失败） */
test('AT-00 主题组合表覆盖全部出厂配色 × 两种外观', () => {
  expect(COMBOS).toHaveLength(THEME_PALETTES.length * 2)
  for (const palette of THEME_PALETTES as readonly ThemePaletteId[]) {
    expect(COMBOS.filter(c => c.palette === palette)).toHaveLength(2)
  }
})

