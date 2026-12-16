/**
 * 设计系统 E2E 测试
 *
 * 测试主题切换、UI 表面渲染、响应式布局、无障碍
 */
import { test, expect, type Page } from '@playwright/test'
import { launchElectronSession, closeElectronSession, setViewport, emulateCssViewport, type ElectronSession } from './helpers/electron-session'

/**
 * 颜色归一（比较语义而非序列化）：
 * 浏览器把计算值按版本选择 hex / hex+alpha / rgba 三种形态之一（同一色值不同拼写），
 * 断言的契约是「这个颜色」，故先归一成 rgba 再比。
 */
function normalizeColor(value: string): string {
  const text = value.trim().toLowerCase()
  // 2.0 顶栏等玻璃表面用 color-mix 后浏览器序列化为 color(srgb r g b / a)
  const srgb = /^color\(srgb ([0-9.]+) ([0-9.]+) ([0-9.]+)(?: \/ ([0-9.]+))?\)$/.exec(text)
  if (srgb) {
    const channel = (index: number): number => Math.round(Number(srgb[index]) * 255)
    const alpha = srgb[4] === undefined ? 1 : Math.round(Number(srgb[4]) * 100) / 100
    return `rgba(${channel(1)}, ${channel(2)}, ${channel(3)}, ${alpha})`
  }
  const short = /^#([0-9a-f]{3})$/.exec(text)
  if (short) {
    const [r, g, b] = short[1]!.split('').map(ch => parseInt(ch + ch, 16))
    return `rgba(${r}, ${g}, ${b}, 1)`
  }
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(text)
  if (!hex) return text
  const channel = (index: number): number => parseInt(hex[1]!.slice(index, index + 2), 16)
  // alpha 归一到两位小数（浏览器把 0.10196 序列化成 0.1，两侧同精度才可比）
  const alpha = hex[2] === undefined ? 1 : Math.round((parseInt(hex[2], 16) / 255) * 100) / 100
  return `rgba(${channel(0)}, ${channel(2)}, ${channel(4)}, ${alpha})`
}

test.describe('Design System - Theme', () => {
  let session: ElectronSession

  test.afterEach(async () => {
    // launchElectronSession 本身失败时 session 为 undefined：跳过关闭避免二次抛错掩盖原始失败
    if (session) await closeElectronSession(session)
  })

  test('默认浅色主题渲染', async () => {
    session = await launchElectronSession('design-theme-default')

    // 等待 data-theme 属性被设置
    await expect.poll(() =>
      session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    ).toBe('light')

    // 背景色 CSS 变量应为设计令牌规定的浅色底
    // （设计令牌色值为设计系统契约：variables.scss 规定值，令牌调整时需同步此处）
    const bgColor = await session.page.evaluate(() => {
      return getComputedStyle(document.documentElement).getPropertyValue('--ink-bg').trim()
    })
    // 颜色比较按语义归一（浏览器计算值的拼写形态随版本变化：hex / hex+alpha / rgba）
    expect(normalizeColor(bgColor)).toBe('rgba(245, 244, 241, 1)')
  })

  test('暗色主题偏好持久化后重载由应用恢复', async () => {
    session = await launchElectronSession('design-theme-toggle')

    // 初始为浅色
    await expect.poll(() =>
      session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    ).toBe('light')

    // 仅经应用自身持久化路径写偏好（themeSet → main config.json 权威源）并重新加载：
    // data-theme 由应用 useTheme 启动对账逻辑恢复，而非测试直接写属性，避免自回显。
    // 口径说明：localStorage 仅是首帧缓存，main config.json 为权威（双真源分叉修复后的契约）
    await session.page.evaluate(() => window.inkmind.settings.themeSet({ variant: 'dark' }))
    await session.page.reload()
    await expect.poll(() =>
      session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    ).toBe('dark')

    // 恢复浅色偏好并重载，验证应用恢复为浅色
    await session.page.evaluate(() => window.inkmind.settings.themeSet({ variant: 'light' }))
    await session.page.reload()
    await expect.poll(() =>
      session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    ).toBe('light')
  })

  test('暗色主题 CSS 变量正确应用', async () => {
    session = await launchElectronSession('design-theme-dark')

    // 通过应用持久化路径 + 重载切换到暗色（由 useTheme 启动对账应用）
    await session.page.evaluate(() => window.inkmind.settings.themeSet({ variant: 'dark' }))
    await session.page.reload()
    await expect.poll(() =>
      session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    ).toBe('dark')

    // 检查暗色主题的关键 CSS 变量（variables.scss [data-theme="dark"] 规定值）
    const vars = await session.page.evaluate(() => {
      const styles = getComputedStyle(document.documentElement)
      return {
        bg: styles.getPropertyValue('--ink-bg').trim(),
        text: styles.getPropertyValue('--ink-text').trim(),
        primary: styles.getPropertyValue('--ink-primary').trim(),
        accent: styles.getPropertyValue('--ink-accent').trim(),
        border: styles.getPropertyValue('--ink-border').trim(),
      }
    })

    // 颜色比较按语义归一（浏览器计算值的拼写形态随版本变化：hex / hex+alpha / rgba）
    expect(normalizeColor(vars.bg)).toBe('rgba(19, 20, 23, 1)')
    expect(normalizeColor(vars.text)).toBe('rgba(233, 231, 227, 1)')
    expect(normalizeColor(vars.primary)).toBe('rgba(233, 231, 227, 1)')
    expect(normalizeColor(vars.accent)).toBe('rgba(217, 162, 101, 1)')
    expect(normalizeColor(vars.border)).toBe('rgba(237, 235, 231, 0.12)')
  })
})

test.describe('Design System - UI Surfaces', () => {
  let session: ElectronSession

  test.afterEach(async () => {
    if (session) await closeElectronSession(session)
  })

  test('小说列表页渲染正确', async () => {
    session = await launchElectronSession('design-ui-list')

    // 等待 AppHeader 渲染
    await expect.poll(() =>
      session.page.evaluate(() => document.querySelector('.app-header') !== null)
    ).toBe(true)

    // 2.0 顶栏浮岛胶囊：80% 面板抬升色 + 透明（玻璃层，语义上仍以浅色面板为底）
    const headerBg = await session.page.evaluate(() => {
      const el = document.querySelector('.app-header')
      if (!el) return ''
      return getComputedStyle(el).backgroundColor
    })
    expect(normalizeColor(headerBg)).toBe('rgba(255, 255, 255, 0.8)')
  })

  test('设置页渲染正确', async () => {
    session = await launchElectronSession('design-ui-settings')
    const opened = session.app.waitForEvent('window')
    await session.page.locator('[data-testid="settings-btn"]').first().click()
    const settingsPage = await opened
    await expect(settingsPage.locator('.settings-layout')).toBeVisible()
  })
})

test.describe('Design System - Responsive', () => {
  let session: ElectronSession

  test.afterEach(async () => {
    if (session) await closeElectronSession(session)
  })

  test('小屏幕宽度下页头纵向堆叠', async () => {
    session = await launchElectronSession('design-resp-small')
    // 物理窗口下限 1280（windows.minWidth）：≤1023px 断点只能经 CSS 仿真视口验证
    // （computed style 断言与仿真分叉无关，见 emulateCssViewport 头注）
    const restore = await emulateCssViewport(session.page, { width: 600, height: 800 })

    // ≤1023px 断点：.page-intro 切换为纵向堆叠（NovelListView 媒体查询）
    await expect.poll(() => session.page.evaluate(() => {
      const intro = document.querySelector('.page-intro')
      return intro ? getComputedStyle(intro).flexDirection : ''
    })).toBe('column')
    await restore()
  })

  test('中等屏幕宽度下页头保持横向', async () => {
    session = await launchElectronSession('design-resp-medium')
    // 容器语义：list-main 实宽 = 视口 − 24px 助手窄条；取 1100 使列宽 1076 > 1023 的容器断点
    const restore = await emulateCssViewport(session.page, { width: 1100, height: 800 })

    // 容器宽度 >1023px：@container list-main 不生效，.page-intro 保持默认横向
    await expect.poll(() => session.page.evaluate(() => {
      const intro = document.querySelector('.page-intro')
      return intro ? getComputedStyle(intro).flexDirection : ''
    })).toBe('row')
    await restore()
  })

  test('大屏幕宽度下页头保持横向', async () => {
    session = await launchElectronSession('design-resp-large')
    await setViewport(session.app, session.page, { width: 1920, height: 1080 })

    await expect.poll(() => session.page.evaluate(() => {
      const intro = document.querySelector('.page-intro')
      return intro ? getComputedStyle(intro).flexDirection : ''
    })).toBe('row')
  })
})

test.describe('Design System - Accessibility', () => {
  let session: ElectronSession

  test.afterEach(async () => {
    if (session) await closeElectronSession(session)
  })

  /** 递归扫描 styleSheets（含 @media/@supports 分组子规则）：样式移入媒体查询后不漏检。
   *  kind='style' 匹配 CSSStyleRule.selectorText；kind='media' 匹配 CSSMediaRule.conditionText */
  async function scanCssRules(page: Page, kind: 'style' | 'media', keyword: string): Promise<boolean> {
    return page.evaluate(([k, needle]) => {
      const scan = (rules: CSSRuleList): boolean => {
        for (const rule of Array.from(rules)) {
          if (rule instanceof CSSStyleRule && k === 'style' && rule.selectorText?.includes(needle)) return true
          if (rule instanceof CSSMediaRule && k === 'media' && rule.conditionText?.includes(needle)) return true
          if (rule instanceof CSSGroupingRule && scan(rule.cssRules)) return true
        }
        return false
      }
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          if (sheet.cssRules && scan(sheet.cssRules)) return true
        } catch {
          // 跨域样式表无法访问
        }
      }
      return false
    }, [kind, keyword])
  }

  test('focus-visible 样式已定义', async () => {
    session = await launchElectronSession('design-a11y-focus')

    await expect.poll(() => scanCssRules(session.page, 'style', ':focus-visible'), { timeout: 15_000, intervals: [500] }).toBe(true)
  })

  test('prefers-reduced-motion 媒体查询已定义', async () => {
    session = await launchElectronSession('design-a11y-motion')

    // 样式注入与首屏渲染存在竞态：轮询等待媒体查询出现，而非一次性求值
    await expect.poll(() => scanCssRules(session.page, 'media', 'prefers-reduced-motion'), { timeout: 15_000, intervals: [500] }).toBe(true)
  })

  test('正文前景与背景颜色对比度满足 WCAG AA 标准', async () => {
    session = await launchElectronSession('design-a11y-contrast')

    // 先等待主题就位（data-theme 已设置），避免在主题应用前读取 computed style
    await expect.poll(() =>
      session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    ).toBeTruthy()

    // 真实对比度计算：解析 rgb → 相对亮度 → 对比比值 ≥ 4.5（WCAG AA 正文阈值）。
    // body 背景为透明（rgba(...,0)，主题底色画在其他层）时回退到 --ink-bg 令牌值，
    // 显式处理避免把透明解析成纯黑得到与真实视觉无关的比值。
    const contrast = await session.page.evaluate(() => {
      const style = getComputedStyle(document.body)
      function parseRgb(cssColor: string): [number, number, number] {
        const m = cssColor.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/)
        if (!m) throw new Error(`无法解析颜色: ${cssColor}`)
        return [Number(m[1]), Number(m[2]), Number(m[3])]
      }
      function luminanceOf(rgb: [number, number, number]): number {
        const [r, g, b] = rgb.map(v => {
          const c = v / 255
          return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
        })
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const fg = luminanceOf(parseRgb(style.color))
      const transparent = /rgba\([^)]*,\s*0\s*\)$/.test(style.backgroundColor)
      let bg: number
      if (transparent) {
        // 取实际承载背景的令牌值 --ink-bg（hex → rgb）
        const token = getComputedStyle(document.documentElement).getPropertyValue('--ink-bg').trim()
        const hex = token.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i)
        if (!hex) throw new Error(`--ink-bg 令牌非 hex 格式，无法在透明背景下计算对比度: ${token}`)
        bg = luminanceOf([parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16)])
      } else {
        // 仅非透明背景才解析 backgroundColor（透明分支用令牌值，解析结果会被丢弃）
        bg = luminanceOf(parseRgb(style.backgroundColor))
      }
      const lighter = Math.max(fg, bg)
      const darker = Math.min(fg, bg)
      return { ratio: (lighter + 0.05) / (darker + 0.05), color: style.color, backgroundColor: style.backgroundColor }
    })

    expect(contrast.ratio).toBeGreaterThanOrEqual(4.5)
  })
})