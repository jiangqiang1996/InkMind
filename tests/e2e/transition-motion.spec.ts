/**
 * 页面过渡与动效合理性 E2E 测试。
 *
 * 覆盖设计约束（AGENTS.md §3 窗口首帧门控/白屏治理 + styles/global.scss 无障碍段）：
 *   T1 动效设计令牌取值合理：三档 duration 落在可感知且不拖沓的区间、统一缓动曲线。
 *   T2 路由跳转无过渡动画（App.vue 设计决策）：视图切换为直接挂载，新旧视图零共存、
 *      切换期间无空白根节点（白屏成因回归门禁）。
 *   T3 侧栏折叠/展开为真实宽度过渡（非瞬跳）：transition-property 含 width、时长与令牌
 *      一致、逐帧采样存在严格中间宽度。
 *   T4 命令面板入场动画生效（ink-fade-slide-up，时长 == --ink-duration-base）。
 *   T5 选区 AI 栏进/出场过渡：出场经 selection-bar-leave-active 且退场期禁用指针
 *      （SelectionAIBar.vue 注释钉住的交互契约），完成后整体移出 DOM。
 *   T6 主题切换原子性：切换帧内挂 theme-switching 全局禁用动画、双 rAF 后摘除，
 *      data-theme 与 --ink-bg 同步翻转（useTheme.applyThemeLocal 契约）。
 *   T7 prefers-reduced-motion 无障碍降级：reduce 下全局 transition/animation 时长归零。
 */
import { test, expect, type Page } from '@playwright/test'
import { launchElectronSession, closeElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, seedBodyChapter } from './helpers/workspace'
import { setTheme, THEME_BG } from './helpers/theme'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let session: ElectronSession
let workspace: Page

const novelName = '过渡动效小说'

/** 读取根元素上的动效令牌计算值（px/ms 归一为 ms） */
function durationTokenMs(raw: string): number {
  const value = parseFloat(raw)
  return raw.trim().endsWith('ms') ? value : value * 1000
}

test.beforeAll(async () => {
  session = await launchElectronSession('transition-motion')
  await createNovelViaUI(session.page, novelName)
  await seedBodyChapter(session, novelName, '第一章.txt')
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
  await expect(workspace.locator('.workspace-sidebar .file-tree-node').first()).toBeVisible({ timeout: 15_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('T1: 动效令牌三档时长递增且落在合理区间，缓动曲线统一', async () => {
  const tokens = await workspace.evaluate(() => {
    const style = getComputedStyle(document.documentElement)
    return {
      fast: style.getPropertyValue('--ink-duration-fast').trim(),
      base: style.getPropertyValue('--ink-duration-base').trim(),
      slow: style.getPropertyValue('--ink-duration-slow').trim(),
      ease: style.getPropertyValue('--ink-ease-out').trim(),
    }
  })
  const fast = durationTokenMs(tokens.fast)
  const base = durationTokenMs(tokens.base)
  const slow = durationTokenMs(tokens.slow)
  // 可感知下限（<50ms 视觉等同瞬跳，过渡失去意义）与不拖沓上限（>500ms 阻塞操作感）
  for (const [label, ms] of [['fast', fast], ['base', base], ['slow', slow]] as const) {
    expect(ms, `${label} 档时长应落在 50-500ms 合理区间，实际 ${ms}ms`).toBeGreaterThanOrEqual(50)
    expect(ms, `${label} 档时长应落在 50-500ms 合理区间，实际 ${ms}ms`).toBeLessThanOrEqual(500)
  }
  expect(fast, '三档时长必须严格递增（fast < base < slow）').toBeLessThan(base)
  expect(base).toBeLessThan(slow)
  expect(tokens.ease).toMatch(/^cubic-bezier\(/)
})

test('T2: 路由跳转为直接挂载，新旧视图零共存且根节点无空白间隙', async () => {
  // 列表窗口内导航（兜底重定向路径）：App.vue 明确路由不加 Transition（out-in 退场间隙是白屏成因）
  const page = session.page
  await expect(page.locator('.novel-list-view')).toBeVisible()
  // 导航期间连续采样：配置根节点必须始终有子树（无过渡 = 无卸载间隙）
  const sampling = page.evaluate(() => new Promise<{ blank: number; coexist: number; samples: number }>(resolve => {
    let blank = 0; let coexist = 0; let samples = 0
    const tick = () => {
      samples++
      const root = document.querySelector('.app-config-provider')
      if (root && root.children.length === 0) blank++
      if (document.querySelector('.novel-list-view') && document.querySelector('.settings-layout, .settings-view')) coexist++
      if (samples < 120) requestAnimationFrame(tick)
      else resolve({ blank, coexist, samples })
    }
    requestAnimationFrame(tick)
  }))
  await page.evaluate(() => { window.location.hash = '#/settings' })
  await expect(page.locator('.settings-layout, .settings-view').first()).toBeVisible({ timeout: 10_000 })
  const result = await sampling
  expect(result.blank, '导航期间配置根节点出现空白帧（白屏回归）').toBe(0)
  expect(result.coexist, '导航期间新旧视图共存（说明误加了过渡包装）').toBe(0)
  // 返回路径同口径
  await page.evaluate(() => { window.location.hash = '#/' })
  await expect(page.locator('.novel-list-view')).toBeVisible({ timeout: 10_000 })
})

test('T3: 侧栏折叠为真实宽度过渡，逐帧存在中间值', async () => {
  const sidebar = workspace.locator('.workspace-sidebar')
  const style = await sidebar.evaluate(el => {
    const s = getComputedStyle(el)
    return { property: s.transitionProperty, duration: s.transitionDuration }
  })
  expect(style.property.split(',').map(v => v.trim())).toContain('width')
  expect(durationTokenMs(style.duration.split(',')[0])).toBeGreaterThan(0)

  // 真实过渡的帧率无关证据：rAF 循环持续采样宽度并在过渡存活期间读取 CSSTransition 实体
  // （propertyName=width、duration≈base 令牌）。不依赖 transitionstart 回调时机（满载/追踪下
  // 回调可能晚于 180ms 过渡结束才执行，此时 getAnimations() 为空造成瞬跳假红）；
  // 瞬跳回归（transition:none）全程取不到 CSSTransition，同样被本断言拦截
  const baseMs = durationTokenMs(await workspace.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--ink-duration-base').trim()))
  const recording = workspace.evaluate(() => new Promise<{
    widths: number[]
    anim: { duration: number; property: string } | null
  }>(resolve => {
    const el = document.querySelector('.workspace-sidebar') as HTMLElement
    const widths: number[] = [el.getBoundingClientRect().width]
    let anim: { duration: number; property: string } | null = null
    let frames = 0
    const deadline = performance.now() + 3_000
    const tick = () => {
      const width = el.getBoundingClientRect().width
      widths.push(width)
      if (!anim) {
        const css = el.getAnimations().find(a => a instanceof CSSTransition && (a as CSSTransition).transitionProperty === 'width') as CSSTransition | undefined
        const timing = css?.effect?.getTiming()
        if (css && timing) anim = { duration: Number(timing.duration), property: css.transitionProperty }
      }
      frames++
      const collapsed = width < 1 && widths.length > 5
      if (collapsed || performance.now() >= deadline || frames >= 240) resolve({ widths, anim })
      else requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }))
  await workspace.locator('.sidebar-toggle').click()
  const { widths, anim } = await recording
  expect(widths.length, '未捕获到过渡帧采样（采样循环超时兜底提前返回）').toBeGreaterThan(5)
  const start = widths[0]
  const end = widths[widths.length - 1]
  expect(start, '折叠前侧栏应为展开宽度').toBeGreaterThan(100)
  expect(end, '折叠后侧栏宽度应收敛到 0').toBeLessThan(start / 2)
  expect(anim, 'width 过渡未产生 CSSTransition（瞬跳，过渡失效）').not.toBeNull()
  expect(anim!.property, '过渡属性应为 width').toBe('width')
  expect(anim!.duration, `过渡时长 ${anim!.duration}ms 应等于 base 令牌 ${baseMs}ms（±60ms 容差）`).toBeGreaterThanOrEqual(baseMs - 60)
  expect(anim!.duration).toBeLessThanOrEqual(baseMs + 60)
  // 折叠后内容仍在 DOM（宽度 0）：必须 inert，否则 Tab 会进入不可见区域、键盘焦点"消失"
  expect(await sidebar.evaluate(el => (el as HTMLElement).inert), '折叠侧栏应 inert').toBe(true)
  // 恢复展开，后续用例依赖默认布局
  await workspace.locator('.sidebar-toggle').click()
  await expect.poll(() => sidebar.evaluate(el => el.getBoundingClientRect().width), { timeout: 5_000 }).toBeGreaterThan(100)
  expect(await sidebar.evaluate(el => (el as HTMLElement).inert), '展开侧栏不应 inert').toBe(false)
})

test('T4: 命令面板入场动画生效且时长与令牌一致', async () => {
  await workspace.locator('.workspace-center').click()
  await workspace.keyboard.press('Control+p')
  const palette = workspace.locator('.command-palette')
  await expect(palette).toBeVisible({ timeout: 10_000 })
  const anim = await palette.evaluate(el => {
    const s = getComputedStyle(el)
    return { name: s.animationName, duration: s.animationDuration, ease: s.animationTimingFunction }
  })
  expect(anim.name, '命令面板入场应使用 ink-fade-slide-up 动画').toBe('ink-fade-slide-up')
  const baseToken = await workspace.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ink-duration-base').trim())
  expect(anim.duration).toBe(`${durationTokenMs(baseToken) / 1000}s`)
  expect(anim.ease).not.toBe('ease')
  await workspace.keyboard.press('Escape')
  await expect(palette).toHaveCount(0, { timeout: 5_000 })
})

test('T5: 选区栏出场经 leave 过渡且退场期禁用指针', async () => {
  const cm = workspace.locator('.canvas-codemirror .cm-content')
  // 目录树默认折叠：先展开「正文」目录再点击章节（选区栏门控为仅正文目录弹出）
  const sidebar = workspace.locator('.workspace-sidebar')
  await sidebar.locator('.file-tree-node.is-directory', { hasText: '正文' }).first().click({ timeout: 20_000 })
  const bodyFile = sidebar.locator('.file-tree-name', { hasText: '第一章.txt' }).first()
  await expect(bodyFile).toBeVisible({ timeout: 10_000 })
  await bodyFile.click()
  await cm.click()
  const bar = workspace.locator('.selection-ai-bar')
  // 基态栏不带 transition（enter-active/leave-active 才挂 opacity+transform 过渡）：
  // 过渡时长/属性必须在 active 阶段采样，MutationObserver 事件驱动捕获两阶段（生命周期短于轮询间隔）
  const observing = workspace.evaluate(() => {
    const { promise, resolve } = Promise.withResolvers<{
      enter: { property: string; duration: string } | null
      leaveActive: boolean
      pointerDisabled: boolean
    }>()
    let enter: { property: string; duration: string } | null = null
    let leaveActive = false
    let pointerDisabled = false
    const obs = new MutationObserver(() => {
      const el = document.querySelector('.selection-ai-bar')
      if (!el) return
      const s = getComputedStyle(el)
      if (el.classList.contains('selection-bar-enter-active') && !enter) {
        enter = { property: s.transitionProperty, duration: s.transitionDuration }
      }
      if (el.classList.contains('selection-bar-leave-active')) {
        leaveActive = true
        if (s.pointerEvents === 'none') pointerDisabled = true
      }
    })
    obs.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'], childList: true })
    setTimeout(() => { obs.disconnect(); resolve({ enter, leaveActive, pointerDisabled }) }, 3_000)
    return promise
  })
  await workspace.keyboard.press('Control+a')
  await expect(bar).toBeVisible({ timeout: 5_000 })
  // 键盘折叠选区（点击空白处会被悬浮栏拦截——选区栏恰在选区上方）
  await workspace.keyboard.press('ArrowLeft')
  await expect(bar).toHaveCount(0, { timeout: 5_000 })
  const result = await observing
  expect(result.enter, '选区栏入场未经过 selection-bar-enter-active 过渡阶段').not.toBeNull()
  expect(result.enter!.property).toContain('opacity')
  expect(durationTokenMs(result.enter!.duration.split(',')[0])).toBeGreaterThan(0)
  expect(result.leaveActive, '选区栏退场未经过 selection-bar-leave-active 过渡（瞬移消失）').toBe(true)
  expect(result.pointerDisabled, '退场过渡期间未禁用指针（点击静默无效交互回归）').toBe(true)
})

test('T6: 主题切换原子性——theme-switching 挂起后摘除，颜色单帧翻转', async () => {
  const before = await workspace.evaluate(() => document.documentElement.getAttribute('data-theme'))
  const target = before === 'dark' ? 'light' : 'dark'
  // 观察 html 的 class 变化：切换期间必须出现 theme-switching（全局禁动画帧）且随后被摘除
  const watching = workspace.evaluate(() => new Promise<{ added: boolean; removedAfter: number }>(resolve => {
    const root = document.documentElement
    let added = false
    let removedAfter = -1
    const obs = new MutationObserver(() => {
      if (root.classList.contains('theme-switching')) added = true
      else if (added && removedAfter < 0) removedAfter = performance.now()
    })
    obs.observe(root, { attributes: true, attributeFilter: ['class'] })
    setTimeout(() => { obs.disconnect(); resolve({ added, removedAfter }) }, 2_000)
  }))
  // 主题入口现为两轴菜单（外观档 + 配色档）：切换外观档同样走 setMode → applyThemeLocal 的原子路径
  await setTheme(workspace, target)
  await workspace.waitForFunction(
    ({ theme, bg }) => document.documentElement.getAttribute('data-theme') === theme &&
      getComputedStyle(document.documentElement).getPropertyValue('--ink-bg').trim().toLowerCase() === bg[theme as keyof typeof bg],
    { theme: target, bg: THEME_BG },
    { timeout: 10_000 },
  )
  const result = await watching
  expect(result.added, '主题切换未挂 theme-switching 原子类（各区域按不同时长动画换色 → 闪烁回归）').toBe(true)
  expect(result.removedAfter, 'theme-switching 未在双 rAF 后摘除（交互动画被永久禁用）').toBeGreaterThan(0)
  // 复原主题，避免污染后续用例
  await setTheme(workspace, before as 'light' | 'dark')
})

test('T7: prefers-reduced-motion 降级——全局过渡与动画时长归零', async () => {
  await workspace.emulateMedia({ reducedMotion: 'reduce' })
  // CDP 媒体仿真生效与渲染端样式重算异步：单帧采样与重算竞态（间歇 flake），
  // 先轮询代表元素收敛到 reduce 口径再全量快照（样式重算按帧全局生效）
  await expect.poll(
    () => workspace.evaluate(() => {
      const el = document.querySelector('.workspace-sidebar')
      if (!el) return Number.NaN
      const raw = getComputedStyle(el).transitionDuration.split(',')[0]
      const v = parseFloat(raw)
      return raw.trim().endsWith('ms') ? v : v * 1000
    }),
    { timeout: 5_000 }
  ).toBeLessThanOrEqual(1)
  const samples = await workspace.evaluate(() => {
    const selectors = ['.workspace-sidebar', '.section-btn', '.topbar-btn', '.file-tree-node']
    return selectors.map(sel => {
      const el = document.querySelector(sel)
      if (!el) return null
      const s = getComputedStyle(el)
      return { sel, transition: s.transitionDuration, animation: s.animationDuration }
    }).filter(Boolean) as Array<{ sel: string; transition: string; animation: string }>
  })
  expect(samples.length, '采样元素应全部存在于工作台 DOM').toBeGreaterThanOrEqual(3)
  for (const sample of samples) {
    // global.scss 无障碍段：reduce 下 * 选择器把两类时长压到 0.01ms（computed 0s 或 1e-05s）
    for (const token of sample.transition.split(',').concat(sample.animation.split(','))) {
      const ms = durationTokenMs(token)
      expect(ms, `${sample.sel} 在 reduce 下仍存在 >1ms 的动效时长（${token}）`).toBeLessThanOrEqual(1)
    }
  }
  await workspace.emulateMedia({ reducedMotion: 'no-preference' })
  // 恢复后动效回归（防止 emulateMedia 泄漏出本用例）
  await expect.poll(
    () => workspace.evaluate(() => {
      const raw = getComputedStyle(document.querySelector('.workspace-sidebar')!).transitionDuration.split(',')[0]
      const v = parseFloat(raw)
      return raw.trim().endsWith('ms') ? v : v * 1000
    }),
    { timeout: 5_000 }
  ).toBeGreaterThan(1)
})

/** 底栏页签计算样式快照（页面上下文读取结果的具名契约） */
interface TabSnapshot {
  theme: string | null
  raisedToken: string
  lineToken: string
  tabs: Array<{ selected: boolean; bg: string; borderWidth: string; borderColor: string }>
}

/** 读取底栏页签计算样式（颜色归一为无空白小写 rgb/rgba 形态，供字符串等价比对：
 *  令牌可以是 hex（如 --ink-panel-raised）而计算样式恒为 rgb()，两侧都归一到 rgb 才可比） */
async function readTabSnapshot(page: Page): Promise<TabSnapshot> {
  return page.evaluate(() => {
    const root = document.documentElement
    const toComparable = (input: string): string => {
      const value = input.trim().toLowerCase()
      // hex：三位与六位都归一为 rgba(r,g,b,1)（令牌可能写 #fff，计算样式恒为 rgb()）
      const short = value.match(/^#([0-9a-f]{3})$/)
      if (short) {
        const [r, g, b] = short[1].split('').map(ch => parseInt(ch + ch, 16))
        return `rgba(${r},${g},${b},1)`
      }
      const hex = value.match(/^#([0-9a-f]{6})$/)
      if (hex) {
        const n = parseInt(hex[1], 16)
        return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},1)`
      }
      // hex 带 alpha（#rrggbbaa）：归一为 rgba(r,g,b,a)——令牌可写 8 位 hex，计算样式恒为 rgba()
      // （alpha 归一到两位小数：浏览器把 0.10196 序列化成 0.1，两侧同精度才可比）
      const hexAlpha = value.match(/^#([0-9a-f]{6})([0-9a-f]{2})$/)
      if (hexAlpha) {
        const n = parseInt(hexAlpha[1], 16)
        const alpha = Math.round((parseInt(hexAlpha[2], 16) / 255) * 100) / 100
        return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`
      }
      // rgb()/rgba()：统一为 rgba(r,g,b,<数值>) —— 令牌文本 'rgba(…,0.10)' 与计算样式 'rgba(…,0.1)' 才可比
      const fn = value.match(/^rgba?\(([^)]+)\)$/)
      if (fn) {
        const parts = fn[1].split(',').map(part => part.trim())
        const channels = parts.slice(0, 3).map(part => String(Number(part)))
        const alpha = parts.length > 3 ? Number(parts[3]) : 1
        return `rgba(${channels.join(',')},${alpha})`
      }
      return value.replace(/\s+/g, '')
    }
    const clean = (v: string) => toComparable(v)
    return {
      theme: root.getAttribute('data-theme'),
      // 选中页签是「面板上的抬升芯片」：底 = --ink-panel-raised（浮层/卡片档）
      raisedToken: clean(getComputedStyle(root).getPropertyValue('--ink-panel-raised')),
      lineToken: clean(getComputedStyle(root).getPropertyValue('--ink-line')),
      tabs: [...document.querySelectorAll('.timeline-tabs button')].map(b => {
        const s = getComputedStyle(b)
        return {
          selected: b.getAttribute('aria-selected') === 'true',
          bg: clean(s.backgroundColor),
          borderWidth: s.borderTopWidth,
          borderColor: clean(s.borderTopColor),
        }
      }),
    }
  })
}

test('T8: 底栏页签消费主题令牌——亮暗两态均无 UA 按钮回落', async () => {
  // 回归背景：.timeline-tabs button 曾无样式，回落 UA 按钮外观（亮灰芯片+黑描边），
  // 亮暗两态都不入调色板，换色走 UA 控件重绘与墨色表面观感脱节。
  // 契约：选中页签底 = --ink-panel-raised（抬升芯片档）、边框 = --ink-line；未选中页签全透明、边框透明；边框宽 1px。
  const assertTabs = (snap: TabSnapshot) => {
    // 底栏页签现状一枚（版本历史）：令牌断言与页签枚数无关
    expect(snap.tabs.length, '底栏页签应存在').toBeGreaterThanOrEqual(1)
    for (const tab of snap.tabs) {
      if (tab.selected) {
        expect(tab.bg, `${snap.theme} 态选中页签底应等于 --ink-panel-raised 令牌`).toBe(snap.raisedToken)
        expect(tab.borderColor, `${snap.theme} 态选中页签边框应等于 --ink-line 令牌`).toBe(snap.lineToken)
      } else {
        expect(tab.bg, `${snap.theme} 态未选中页签应全透明（UA 按钮回落为不透明灰底）`).toBe('rgba(0,0,0,0)')
        expect(tab.borderColor, `${snap.theme} 态未选中页签边框应透明（UA 回落为实色描边）`).toBe('rgba(0,0,0,0)')
      }
      expect(tab.borderWidth, `${snap.theme} 态页签边框宽度应为 1px（UA 回落为 2px）`).toBe('1px')
    }
  }

  const before = await workspace.evaluate(() => document.documentElement.getAttribute('data-theme') ?? 'light')
  assertTabs(await readTabSnapshot(workspace))
  const target = before === 'dark' ? 'light' : 'dark'
  // 主题入口现为两轴菜单：外观档切换走同一 setMode 路径（setTheme 内部驱动真实入口并等令牌生效）
  await setTheme(workspace, target)
  assertTabs(await readTabSnapshot(workspace))
  // 复原主题并复核快照，避免污染后续用例
  await setTheme(workspace, before as 'light' | 'dark')
  assertTabs(await readTabSnapshot(workspace))
})
