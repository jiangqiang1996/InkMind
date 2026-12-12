import type { ElectronApplication, Page } from '@playwright/test'

/** 主题背景令牌值（来源 variables.scss：--ink-bg 亮色 #F5F4F1 / 暗色 #131417）。
 *  单一事实来源（原先 ui-audit 与 visual-regression 各持一份且行为已漂移）；令牌调整时仅需同步此处 */
export const THEME_BG: Record<'light' | 'dark', string> = { light: '#f5f4f1', dark: '#131417' }

/** 出厂配色清单（与 defaults/constants.json theme.palettes 同源） */
export const THEME_PALETTES = ['ink', 'amber', 'teal'] as const

export type ThemePaletteId = typeof THEME_PALETTES[number]

/** 配色主色（--ink-primary 的亮/暗档）：用于断言配色切换真的换了品牌层（读属性会出现「属性已换而色未生效」的假绿） */
export const PALETTE_PRIMARY: Record<ThemePaletteId, { light: string; dark: string }> = {
  ink: { light: '#201c18', dark: '#e9e7e3' },
  amber: { light: '#c2410c', dark: '#fb923c' },
  teal: { light: '#0f766e', dark: '#2dd4bf' },
}

/** 当页是否有明暗切换入口（三窗口各有；子面板/弹窗无顶栏则回落直改 DOM） */
async function hasThemeEntry(page: Page): Promise<boolean> {
  return (await page.locator('[data-testid="theme-mode-toggle-btn"]').count()) > 0
}

/** 无入口窗口的 DOM 回落（子面板/弹窗上下文）：只翻属性与 localStorage，naive 色板在下次开窗生效 */
async function applyThemeLocally(page: Page, axis: 'theme' | 'palette', value: string): Promise<void> {
  await page.evaluate(({ axis, value }) => {
    const key = axis === 'theme' ? 'inkmind-theme' : 'inkmind-theme-palette'
    const attr = axis === 'theme' ? 'data-theme' : 'data-palette'
    localStorage.setItem(key, value)
    document.documentElement.setAttribute(attr, value)
    document.querySelectorAll(`[${attr}]`).forEach(el => el.setAttribute(attr, value))
  }, { axis, value })
}

/** 条件等待：外观 CSS 变量真正生效（替代固定等待，慢机器上主题切换更慢） */
async function waitThemeApplied(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.waitForFunction(
    (bg) => getComputedStyle(document.documentElement).getPropertyValue('--ink-bg').trim().toLowerCase() === bg,
    THEME_BG[theme],
    { timeout: 5_000 },
  )
}

/** 条件等待：配色品牌层 primary 生效（配色轴唯一可变层） */
async function waitPaletteApplied(page: Page, palette: ThemePaletteId): Promise<void> {
  const expected = PALETTE_PRIMARY[palette]
  await page.waitForFunction(
    (colors) => {
      const primary = getComputedStyle(document.documentElement).getPropertyValue('--ink-primary').trim().toLowerCase()
      return primary === colors.light || primary === colors.dark
    },
    expected,
    { timeout: 5_000 },
  )
}

/**
 * 切换明暗外观：点击右上角明暗切换按钮（三窗口真实入口，点击即切换——已是目标态则不点）。
 *
 *  必须走真实入口：App.vue 的 NConfigProvider :theme/:theme-overrides 由 useTheme 驱动，
 *  只翻 data-theme 属性不会让 naive-ui 重算色板——组件会留着亮色板前景，在暗底上量出假缺陷。
 *  setMode 内已含 themeSet 持久化与跨窗口广播，故不再单独调 IPC。
 */
export async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  const already = await page.evaluate(t => document.documentElement.getAttribute('data-theme') === t, theme)
  if (!already) {
    if (await hasThemeEntry(page)) await page.locator('[data-testid="theme-mode-toggle-btn"]').first().click()
    else await applyThemeLocally(page, 'theme', theme)
  }
  await waitThemeApplied(page, theme)
}

/** 复用已有设置窗（URL 哈希定位）；没有则经列表窗头部「设置」入口新开一个 */
async function ensureSettingsWindow(app: ElectronApplication): Promise<{ settings: Page; opened: boolean }> {
  const existing = app.windows().find(page => page.url().includes('#/settings'))
  if (existing) return { settings: existing, opened: false }
  const list = app.windows().find(page => !page.url().includes('#/settings') && !page.url().includes('#/novel')) ?? app.windows()[0]
  const windowOpened = app.waitForEvent('window')
  await list.locator('[data-testid="settings-btn"]').first().click()
  const settings = await windowOpened
  await settings.locator('.settings-layout').waitFor({ timeout: 15_000 })
  return { settings, opened: true }
}

/**
 * 切换配色风格：唯一入口 = 设置窗「主题」面板（右上角只留明暗切换，与产品入口一一对应）。
 * 复用已有设置窗；由本函数新开的设置窗在收尾时关闭（自带设置窗生命周期的用例复用现有窗口，不会误关）。
 * 生效判据取品牌层 primary：读 data-palette 属性会出现「属性已换而色未生效」的假绿。
 */
export async function setPalette(app: ElectronApplication, target: Page, palette: ThemePaletteId): Promise<void> {
  const already = await target.evaluate(p => document.documentElement.getAttribute('data-palette') === p, palette)
  if (already) {
    await waitPaletteApplied(target, palette)
    return
  }
  const { settings, opened } = await ensureSettingsWindow(app)
  try {
    await settings.locator('[data-testid="settings-nav-theme"]').click()
    await settings.locator(`[data-testid="theme-palette-${palette}"]`).click()
    // 源窗口（设置窗）自身经 setPalette 本地即时生效；其余窗口随主进程广播落地
    await waitPaletteApplied(settings, palette)
    if (target !== settings) await waitPaletteApplied(target, palette)
  } finally {
    if (opened) await settings.close()
  }
}
