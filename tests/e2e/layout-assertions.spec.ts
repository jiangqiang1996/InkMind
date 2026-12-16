/**
 * 布局断言测试 — 程序化验证 CSS 间距、尺寸、网格
 *
 * 不依赖截图，直接读取 computed style 断言关键布局值。
 * 这些测试在 CI 中作为视觉回归的补充（视觉回归有时因字体渲染差异不稳定）。
 */
import { test, expect, type Page } from '@playwright/test'
import { launchElectronSession, closeElectronSession, setViewport, emulateCssViewport, type ElectronSession } from './helpers/electron-session'
import { basename } from 'node:path'
import { createNovelViaUI, novelDir, seedOutlineFile } from './helpers/workspace'
import { readFactoryJson } from './fixtures/factory-json'

// ── 小说列表 — 间距与网格 ───────────────────────────────

test.describe('Layout — 小说列表间距', () => {
  let session: ElectronSession

  test.beforeAll(async () => {
    session = await launchElectronSession('layout-list')
    // launchElectronSession 已轮询工作区路径就绪并设置视口，无需固定等待
    await createNovelViaUI(session.page, '测试书甲')
    await createNovelViaUI(session.page, '测试书乙')
    // 后续「≥2 列」与标题断言都依赖至少 2 张卡片，显式兜底断言
    const cardCount = await session.page.evaluate(() =>
      document.querySelectorAll('.novel-card').length
    )
    expect(cardCount).toBeGreaterThanOrEqual(2)
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('卡片网格 gap ≥ 24px', async () => {
    const gap = await session.page.evaluate(() => {
      const grid = document.querySelector('.novel-list-grid') as HTMLElement | null
      if (!grid) return null
      return getComputedStyle(grid).gap
    })
    expect(gap).toBeTruthy()
    // 先断言 px 格式再解析：gap 为 normal 等非像素值时报错直指格式而非 NaN 比较。
    // computed gap 为单 token（行列相同）或「行 列」双 token：逐一断言 ≥24px，防列间距回归漏检
    for (const token of gap!.split(' ')) {
      expect(token).toMatch(/^\d+(\.\d+)?px$/)
      expect(parseFloat(token)).toBeGreaterThanOrEqual(24)
    }
  })

  test('页面 padding ≥ 32px（桌面端）', async () => {
    // setViewport 物理改窗并同步 CSS 视口，媒体查询同步生效，无需固定等待
    await setViewport(session.app, session.page, { width: 2560, height: 1440 })
    const padding = await session.page.evaluate(() => {
      const list = document.querySelector('.novel-list') as HTMLElement | null
      if (!list) return null
      const style = getComputedStyle(list)
      return {
        top: parseInt(style.paddingTop, 10),
        left: parseInt(style.paddingLeft, 10),
        right: parseInt(style.paddingRight, 10),
      }
    })
    expect(padding).toBeTruthy()
    expect(padding!.top).toBeGreaterThanOrEqual(32)
    expect(padding!.left).toBeGreaterThanOrEqual(32)
    expect(padding!.right).toBeGreaterThanOrEqual(32)
  })

  test('移动端 padding ≥ 24px', async () => {
    // 375px 低于物理窗口下限（windows.minWidth=1280）：断点断言走 CSS 仿真视口，
    // 用后恢复物理视口（后续用例的 setViewport 收敛对账依赖真实 innerWidth）
    const restore = await emulateCssViewport(session.page, { width: 375, height: 812 })
    try {
      const padding = await session.page.evaluate(() => {
        const list = document.querySelector('.novel-list') as HTMLElement | null
        if (!list) return null
        return parseInt(getComputedStyle(list).paddingLeft, 10)
      })
      // 与桌面端用例一致的 null 防护：先显式断言元素存在再比较
      expect(padding, '.novel-list 应存在').not.toBeNull()
      expect(padding!).toBeGreaterThanOrEqual(24)
    } finally {
      await restore()
    }
  })

  test('卡片网格至少有 2 列（桌面端 2560px）', async () => {
    await setViewport(session.app, session.page, { width: 2560, height: 1440 })
    const columnCount = await session.page.evaluate(() => {
      const grid = document.querySelector('.novel-list-grid') as HTMLElement | null
      if (!grid) return 0
      // 直接读取解析后的轨道列表（如 "293px 293px 293px"），
      // 避免 (gridWidth+gap)/(cardWidth+gap) 公式对 1fr 轨道恒成立、无法区分坍缩
      const tracks = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/)
      return tracks.filter(t => /^\d+(\.\d+)?px$/.test(t)).length
    })
    expect(columnCount).toBeGreaterThanOrEqual(2)
  })

  test('卡片标题不溢出（text-overflow: ellipsis 生效）', async () => {
    // 显式设置桌面视口：不隐式继承上一用例遗留的 2560px（--grep 单独运行时前提同样成立）
    await setViewport(session.app, session.page, { width: 2560, height: 1440 })
    // 创建一个 50 字上限的超长标题，确保真实触发溢出场景
    const longName = '溢'.repeat(50)
    await createNovelViaUI(session.page, longName)

    const overflow = await session.page.evaluate((expectedName: string) => {
      const titles = document.querySelectorAll('.novel-card-title')
      const results: Array<{ text: string; scrollWidth: number; clientWidth: number; hasEllipsis: boolean; isLongTitle: boolean }> = []
      for (const title of titles) {
        const style = getComputedStyle(title)
        results.push({
          text: title.textContent ?? '',
          scrollWidth: title.scrollWidth,
          clientWidth: title.clientWidth,
          hasEllipsis: style.textOverflow === 'ellipsis' && style.overflow === 'hidden' && style.whiteSpace === 'nowrap',
          isLongTitle: title.textContent === expectedName,
        })
      }
      return results
    }, longName)
    expect(overflow.length).toBeGreaterThan(0)
    for (const item of overflow) {
      expect(item.hasEllipsis).toBe(true)
    }
    // 超长标题必须真实溢出（scrollWidth > clientWidth），证明省略号场景被触发而非空转
    const longTitle = overflow.find(item => item.isLongTitle)
    expect(longTitle).toBeDefined()
    expect(longTitle!.scrollWidth).toBeGreaterThan(longTitle!.clientWidth)
  })
})

// ── 设置页 — 布局 ───────────────────────────────────────

test.describe('Layout — 设置页', () => {
  let session: ElectronSession

  test.afterEach(async () => {
    await closeElectronSession(session)
  })

  test('设置布局左右分栏存在', async () => {
    session = await launchElectronSession('layout-settings')
    const opened = session.app.waitForEvent('window')
    await session.page.locator('[data-testid="settings-btn"]').first().click()
    const settingsPage = await opened
    await expect(settingsPage.locator('.settings-layout')).toBeVisible()

    // .settings-layout 已由上一行 toBeVisible 断言，此处只补充 .settings-nav 存在性（消除重复查询）
    const hasNav = await settingsPage.evaluate(() => document.querySelector('.settings-nav') !== null)
    expect(hasNav, '.settings-nav 应存在').toBe(true)
  })

  /**
   * 侧栏滚动时分组标题（sticky）必须紧贴侧栏滚动视口顶边。
   *
   * 回归缺陷：滚动容器带 padding-top 时，sticky 的 top:0 落在内容盒顶而非边框盒顶，
   * 粘顶带上方留出一条与侧栏同色的透明缝，导航项滑进缝里会露出半截字，与带内标题叠成「文字重叠」
   * （滚动时窗口左上角可见）。本用例逐档滚动并在每个滚动位取几何，钉住「带顶 == 视口顶」。
   *
   * 滚动容器是 .settings-nav-scroll：外壳 .settings-nav 现在还要常驻顶部过滤框，
   * 自身不滚动，可滚的是它下方的清单区。契约（标题贴顶）不变，探针跟着指到真实滚动容器。
   */
  test('侧栏滚动时分组标题紧贴滚动视口顶边（顶边透明缝会让滚动行露半截字叠成文字重叠）', async () => {
    session = await launchElectronSession('layout-settings-sticky')
    const opened = session.app.waitForEvent('window')
    await session.page.locator('[data-testid="settings-btn"]').first().click()
    const settingsPage = await opened
    await expect(settingsPage.locator('.settings-layout')).toBeVisible()
    // 分组后导航总高超过窗口才有滚动场景：钉到应用最小窗口尺寸（导航必然溢出）
    await setViewport(session.app, settingsPage, { width: 1280, height: 720 })

    // 先取可滚动区间：溢出量为 0 时本用例的场景不存在，钉最小尺寸后仍无溢出即布局已改小到不该有粘顶
    const metrics = await settingsPage.evaluate(() => {
      const nav = document.querySelector('.settings-nav-scroll') as HTMLElement
      return { overflow: nav.scrollHeight - nav.clientHeight }
    })
    expect(metrics.overflow, '导航应可纵向滚动（分组后总高超过最小窗口高度）').toBeGreaterThan(0)

    // 逐档滚动：每个滚动位上被钉住的标题都应贴顶。至少要钉住一次，否则本用例空转
    let checked = 0
    for (const step of [1, 2, 3, 4, 5]) {
      const probe = await settingsPage.evaluate((ratio) => {
        const nav = document.querySelector('.settings-nav-scroll') as HTMLElement
        nav.scrollTop = Math.round((nav.scrollHeight - nav.clientHeight) * ratio)
        const navRect = nav.getBoundingClientRect()
        // rgb(r,g,b) 与 rgba(r,g,b,a) 都要解析：Chromium 对全不透明色归一为 rgb()，
        // 半透明保留 rgba() 的第四分量（此值即「会不会透字」的唯一判据）
        const alphaOf = (color: string): number => {
          const parts = color.match(/[\d.]+/g)
          if (!parts || parts.length < 3) return Number.NaN
          return parts.length > 3 ? Number(parts[3]) : 1
        }
        const titles = [...nav.querySelectorAll('.settings-nav-group-title')].map(el => {
          const rect = el.getBoundingClientRect()
          // 分组盒（含组内留白）是 sticky 的约束盒：组顶/组底相对视口顶边的位置决定标题该否被钉住
          const group = (el.closest('.settings-nav-group') ?? el).getBoundingClientRect()
          const style = getComputedStyle(el)
          return {
            text: (el.textContent ?? '').trim(),
            offsetTop: rect.top - navRect.top,
            width: rect.width,
            height: rect.height,
            groupTop: group.top - navRect.top,
            groupBottom: group.bottom - navRect.top,
            background: style.backgroundColor,
            alpha: alphaOf(style.backgroundColor),
            position: style.position
          }
        })
        return { scrollTop: nav.scrollTop, navClientWidth: nav.clientWidth, titles }
      }, step / 5)

      // 粘顶契约：标题的流内位置已在视口顶边之上（组顶 < 0，sticky 生效）且所在分组还留有容身
      // 高度（组底 ≥ 标题高，否则是「整组滚出」时的推出态，标题合法地被推到视口顶之上）时，
      // 标题必须被钉在视口顶边。组尚未滚到顶（组顶 ≥ 0）与推出态都不参与断言
      for (const title of probe.titles) {
        if (!(title.groupTop < 0 && title.groupBottom >= title.height)) continue
        checked += 1
        // 粘顶带贴顶：偏移 0（容差 1px 覆盖子像素取整）。带顶下移即顶边出现透明缝，滚动行从缝里露半截字
        expect(title.position, `${title.text} 应为 sticky 粘顶`).toBe('sticky')
        expect(Math.abs(title.offsetTop), `${title.text} 粘顶带应紧贴视口顶边（偏离即顶边出现透明缝，滚动行露半截字叠成文字重叠）`).toBeLessThanOrEqual(1)
        // 不透明底色：半透明底会让带下滚动行透字叠字
        expect(title.alpha, `${title.text} 粘顶带底色应完全不透明（当前 ${title.background}）`).toBe(1)
        // 横向铺满侧栏可视宽度：留白会让滚动行从带侧边探出
        expect(title.width, `${title.text} 粘顶带应铺满侧栏可视宽度`).toBeCloseTo(probe.navClientWidth, 0)
      }
    }
    expect(checked, '各滚动位应至少有一次分组标题被钉在视口顶边，否则本用例空转').toBeGreaterThan(0)
  })
})
// ── 编辑器 — 布局 ───────────────────────────────────────

test.describe('Layout — 编辑器', () => {
  let session: ElectronSession

  test.afterEach(async () => {
    await closeElectronSession(session)
  })

  test('编辑器三栏布局存在（侧边栏 + 画布 + 面板）', async () => {
    session = await launchElectronSession('layout-editor')
    const novelName = '布局测试小说'
    await createNovelViaUI(session.page, novelName)
    const opened = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
    const workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible()
    // 工作台 shell 先于三栏子树挂载：等画布节点出现再做 DOM 结构断言，避免空窗期假失败
    await expect(workspace.locator('.editor-canvas')).toBeVisible({ timeout: 10_000 })

    const layout = await workspace.evaluate(() => ({
      hasSidebar: document.querySelector('.workspace-sidebar') !== null,
      hasCanvas: document.querySelector('.editor-canvas') !== null,
      hasPanel: document.querySelector('.workspace-panel') !== null,
    }))
    expect(layout).toEqual({ hasSidebar: true, hasCanvas: true, hasPanel: true })
  })
  test('编辑区撑满画布且点击纸张空白处即聚焦落光标', async () => {
    session = await launchElectronSession('layout-editor-fill')
    const novelName = '编辑区撑满小说'
    await createNovelViaUI(session.page, novelName)
    // 新契约：初始目录为空；本用例依赖的总纲文档由测试在打开工作台前落盘
    await seedOutlineFile(session, novelName)
    const opened = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
    const workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible()
    // 目录树默认折叠：先展开「总纲」，再点击 00-总纲.md
    await workspace.locator('.workspace-sidebar').locator('.file-tree-node.is-directory', { hasText: '总纲' }).first().click()
    await workspace.locator('.file-tree-name', { hasText: '00-总纲.md' }).click()
    await expect(workspace.locator('.canvas-codemirror .cm-content')).toBeVisible({ timeout: 10_000 })

    // 中栏宽度由两侧可拖拽面板决定：窄容器（@container editor-canvas ≤860px）按设计给纸张
    // 上下 14px 内缩，宽容器为 0。故断言不变量「除设计内缩外的死带为 0、编辑器占满纸张」——
    // 既不依赖窗口/面板宽度，又保住历史缺陷（纸张底部约 100px 不可点、不可聚焦）的回归守卫。
    const heights = await workspace.evaluate(() => {
      const surface = document.querySelector('.canvas-surface')!.getBoundingClientRect()
      const cmEditor = document.querySelector('.cm-editor')!.getBoundingClientRect()
      const stage = document.querySelector('.writing-stage') as HTMLElement | null
      const inset = stage ? parseFloat(getComputedStyle(stage).marginTop) || 0 : 0
      return { surface: surface.height, cmEditor: cmEditor.height, topGap: cmEditor.top - surface.top, inset }
    })
    expect(heights.topGap - heights.inset).toBeLessThanOrEqual(1)
    expect(heights.cmEditor).toBeGreaterThanOrEqual(heights.surface - heights.inset * 2 - 2)

    // 点击纸张底部空白：编辑器聚焦且光标元素可见（2px 强调色）
    const surfaceBox = (await workspace.locator('.canvas-surface').boundingBox())!
    await workspace.mouse.click(surfaceBox.x + surfaceBox.width / 2, surfaceBox.y + surfaceBox.height - 24)
    await expect(workspace.locator('.cm-editor.cm-focused')).toBeVisible({ timeout: 5_000 })
    const cursor = await workspace.evaluate(() => {
      const el = document.querySelector('.cm-cursor-primary') ?? document.querySelector('.cm-cursor')
      if (!el) return null
      const cs = getComputedStyle(el)
      return { width: parseFloat(cs.borderLeftWidth), visible: cs.visibility !== 'hidden' && cs.display !== 'none' }
    })
    expect(cursor).not.toBeNull()
    expect(cursor!.visible).toBe(true)
    expect(cursor!.width).toBeGreaterThanOrEqual(2)
  })

})

// ── 最小尺寸（1280×720）显示与浮窗缩放 ─────────────────────

test.describe('Layout — 最小尺寸 1280x720 与浮窗缩放', () => {
  let session: ElectronSession
  let workspace: Page

  test.beforeAll(async () => {
    session = await launchElectronSession('layout-min-size')
    await setViewport(session.app, session.page, { width: 1280, height: 720 })
    const novelName = '最小尺寸布局'
    // 小屏环境（VM 视口被 OS 钳到 1280x720）下默认中央位遮挡编辑区/缩放测试热区；
    // 开工作台窗口前把浮窗泊到左上：缩放用例会把浮窗拉到 500x600，左上起点保证放大后
    // 右下角柄仍在 720 高视口内可达（右下起点放大后角柄出屏，第二次拖拽必然失败）。
    // 记忆键按小说隔离（floating-dock.ts dockPosStorageKey）：键后缀为路由 id = 小说目录名（随机 ID），
    // 记录在创建后才存在，seeding 必须晚于 createNovelViaUI
    await createNovelViaUI(session.page, novelName)
    await session.page.evaluate((id: string) => {
      localStorage.setItem(`inkmind-floating-assistant-pos:${id}`, JSON.stringify({ x: 24, y: 48 }))
    }, basename(novelDir(session, novelName)))
    const opened = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
    workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible()
    await setViewport(session.app, workspace, { width: 1280, height: 720 })
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('列表窗口最小尺寸无横向溢出', async () => {
    const overflow = await session.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow, '列表窗口@1280x720 不应横向溢出').toBeLessThanOrEqual(2)
  })

  test('工作区窗口最小尺寸：编辑区保底且无横向溢出', async () => {
    // 打开右侧 AI 面板：三栏同屏是最小尺寸下最拥挤的布局
    if (!(await workspace.locator('.workspace-panel.open').count())) {
      await workspace.locator('.topbar-btn[title="AI 助手（Ctrl+J）"]').click()
      await workspace.locator('.workspace-panel.open').waitFor({ timeout: 5_000 })
    }
    const overflow = await workspace.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow, '工作区窗口@1280x720 不应横向溢出').toBeLessThanOrEqual(2)
    const widths = await workspace.evaluate(() => {
      const w = (s: string) => document.querySelector(s)?.getBoundingClientRect().width ?? 0
      return { sidebar: w('.workspace-sidebar.open'), center: w('.workspace-center'), panel: w('.workspace-panel.open') }
    })
    // 与 EditorLayout 常量一致：侧栏最小 240、面板最小 360、编辑区保底 480
    expect(widths.sidebar).toBeGreaterThanOrEqual(240)
    expect(widths.panel).toBeGreaterThanOrEqual(360)
    expect(widths.center).toBeGreaterThanOrEqual(480)
  })

  test('AI 面板拖到最左不盖住编辑区（编辑区 ≥ 480）', async () => {
    const handle = workspace.locator('[data-testid="panel-resize-handle"]')
    const hb = (await handle.boundingBox())!
    await workspace.mouse.move(hb.x + hb.width / 2, hb.y + 200)
    await workspace.mouse.down()
    await workspace.mouse.move(0, hb.y + 200, { steps: 12 })
    await workspace.mouse.up()
    const center = await workspace.evaluate(() => document.querySelector('.workspace-center')?.getBoundingClientRect().width ?? 0)
    expect(center).toBeGreaterThanOrEqual(478)
  })

  test('AI 悬浮窗角柄缩放：放大生效、缩小钳到最小 300x320', async () => {
    // 开关态归一：重试/前序用例可能遗留打开态，按钮是 toggle，先确认再点
    if (!(await workspace.locator('.floating-assistant').isVisible().catch(() => false))) {
      await workspace.locator('.topbar-btn[title="写作助手（绑定当前文件）"]').click()
    }
    const dock = workspace.locator('.floating-assistant')
    await dock.waitFor({ timeout: 5_000 })
    // 起点归一：拖头部到已知位置并缩到最小，消除重试间 localStorage 残留尺寸/位置
    // 导致角柄出屏、第二次拖拽落空的环境敏感问题（VM 视口被 OS 钳到 1280x720）
    const header = (await dock.locator('.dock-header').boundingBox())!
    await workspace.mouse.move(header.x + 60, header.y + 10)
    await workspace.mouse.down()
    await workspace.mouse.move(84, 58, { steps: 8 })
    await workspace.mouse.up()
    let hb = (await workspace.locator('.dock-resize').boundingBox())!
    await workspace.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
    await workspace.mouse.down()
    await workspace.mouse.move(0, 0, { steps: 10 })
    await workspace.mouse.up()
    // 放大生效（起点 300x320 @ (24,48)，+140/+120 后角柄仍在 720 高视口内）
    const before = (await dock.boundingBox())!
    hb = (await workspace.locator('.dock-resize').boundingBox())!
    await workspace.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
    await workspace.mouse.down()
    await workspace.mouse.move(hb.x + 140, hb.y + 120, { steps: 10 })
    await workspace.mouse.up()
    const grown = (await dock.boundingBox())!
    expect(grown.width - before.width).toBeGreaterThan(100)
    expect(grown.height - before.height).toBeGreaterThan(100)
    // 拖向原点 → 停在最小尺寸
    hb = (await workspace.locator('.dock-resize').boundingBox())!
    await workspace.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
    await workspace.mouse.down()
    await workspace.mouse.move(0, 0, { steps: 12 })
    await workspace.mouse.up()
    const minBox = (await dock.boundingBox())!
    expect(Math.round(minBox.width)).toBe(300)
    expect(Math.round(minBox.height)).toBe(320)
  })

  test('设置窗口最小尺寸无横向溢出', async () => {
    const opened = session.app.waitForEvent('window')
    await session.page.locator('[data-testid="settings-btn"]').first().click()
    const settingsPage = await opened
    await expect(settingsPage.locator('.settings-layout')).toBeVisible()
    await setViewport(session.app, settingsPage, { width: 1280, height: 720 })
    const overflow = await settingsPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow, '设置窗口@1280x720 不应横向溢出').toBeLessThanOrEqual(2)
  })

  // 可拖拽缩放区域的内容列必须铺满容器：消息列曾按 880px 封顶并居中，
  // 面板拖到 880px 以上后两侧各空出一大片（用户报的现象）。
  // 本机物理窗口被 OS 钳到 1280x720，右栏上限（视口 − 编辑区保底 480 − 手柄）只到 ~795px，
  // 够不到旧封顶值，故用 CDP 仿真视口把 CSS 视口放宽到能复现的宽度。
  test('对话面板拖宽后消息列铺满整栏（无居中内容岛留白）', async () => {
    if (!(await workspace.locator('.workspace-panel.open').count())) {
      await workspace.locator('.topbar-btn[title="AI 助手（Ctrl+J）"]').click()
      await workspace.locator('.workspace-panel.open').waitFor({ timeout: 5_000 })
    }
    // 1800px 下三栏全开仍能把右栏拖过 880px 旧封顶（1680px 时 2.0 布局 chrome 与左侧保底只留 ~870px）
    const restore = await emulateCssViewport(workspace, { width: 1800, height: 900 })
    try {
      const handle = workspace.locator('[data-testid="panel-resize-handle"]')
      const hb = (await handle.boundingBox())!
      await workspace.mouse.move(hb.x + hb.width / 2, hb.y + 200)
      await workspace.mouse.down()
      await workspace.mouse.move(0, hb.y + 200, { steps: 12 })
      await workspace.mouse.up()
      const geometry = await workspace.evaluate(() => {
        const panel = document.querySelector('.workspace-panel.open')
        const content = panel?.querySelector('.chat-content')
        if (!panel || !content) return null
        const p = panel.getBoundingClientRect()
        const c = content.getBoundingClientRect()
        return { panel: p.width, content: c.width, rightGap: p.right - c.right, leftGap: c.left - p.left }
      })
      expect(geometry, '右栏面板与消息内容列应同时存在').not.toBeNull()
      // 面板确实被拖到旧封顶值（880px）以上，本用例才具备判别力
      expect(geometry!.panel, '右栏未拖到 880px 以上，用例失去判别力').toBeGreaterThan(900)
      // 铺满：消息列左右两端与面板内缘齐平（差值只剩列表自身内边距）
      expect(Math.round(geometry!.leftGap)).toBeLessThanOrEqual(20)
      expect(Math.round(geometry!.rightGap)).toBeLessThanOrEqual(20)
      expect(geometry!.content).toBeGreaterThan(880)
    } finally {
      await restore()
    }
  })

  // 用户报告：助手抽屉拖到最大时列表被压到 320px，工具条尾部控件被裁剪（「扫描工作空间」切一半）。
  // 保底提到 700（constants ui.chatPanel.listMinWidthPx）后钉两条不变量：抽屉到上限时
  // ① 列表停在保底宽度不再被过度挤压；② 工具条全部控件完整可见（窄容器走折行，不裁剪）。
  // 视角选窗口最小尺寸 1280（抽屉上限最紧的可达窗口），物理改窗而非 CDP 仿真（本组已有物理前提）。
  test('全局助手抽屉拖到上限：列表停在保底宽度，工具条控件完整不裁剪', async () => {
    await setViewport(session.app, session.page, { width: 1280, height: 720 })
    const page = session.page
    // 开关态归一：入口按钮只在抽屉关闭时可见，打开态直接沿用
    const fab = page.locator('.ga-fab')
    if (await fab.isVisible().catch(() => false)) await fab.click()
    await expect(page.locator('.ga-panel')).toBeVisible()
    // 滑入过渡（--ink-duration-base）期间 boundingBox 含位移变换：位移收敛后再量手柄坐标，
    // 否则按过渡中的过期坐标落点打偏（global-assistant-panel.spec.ts 同款等待）
    await expect.poll(() => page.locator('.ga-drawer').evaluate(el => getComputedStyle(el).transform)).toBe('none')
    const handle = page.locator('[data-testid="ga-resize-handle"]')
    const hb = (await handle.boundingBox())!
    await page.mouse.move(hb.x + hb.width / 2, hb.y + 120)
    await page.mouse.down()
    // 拖到视口最左：宽度到达上限（= 视口 − 列表保底 − 手柄）
    await page.mouse.move(0, hb.y + 120, { steps: 15 })
    await page.mouse.up()

    const { ui } = await readFactoryJson<{ ui: { chatPanel: { listMinWidthPx: number } } }>('constants.json')
    const floor = ui.chatPanel.listMinWidthPx

    const collect = () => page.evaluate(() => {
      const main = document.querySelector('.list-main') as HTMLElement | null
      const toolbar = document.querySelector('.list-toolbar') as HTMLElement | null
      if (!main || !toolbar) return null
      const tb = toolbar.getBoundingClientRect()
      let maxRight = -Infinity
      let minLeft = Infinity
      toolbar.querySelectorAll('*').forEach(el => {
        const r = (el as HTMLElement).getBoundingClientRect()
        if (r.width === 0 && r.height === 0) return
        maxRight = Math.max(maxRight, r.right)
        minLeft = Math.min(minLeft, r.left)
      })
      return {
        listMain: main.getBoundingClientRect().width,
        mainOverflow: main.scrollWidth - main.clientWidth,
        toolbarRight: tb.right,
        toolbarLeft: tb.left,
        maxRight,
        minLeft,
      }
    })

    const squeezed = await collect()
    expect(squeezed, '列表主区与工具条应存在').not.toBeNull()
    expect(squeezed!.listMain, '抽屉到上限时列表应停在保底宽度').toBeGreaterThanOrEqual(floor - 2)
    expect(squeezed!.mainOverflow, '列表主区不应出现横向滚动（工具条被裁剪的信号）').toBeLessThanOrEqual(2)
    expect(squeezed!.maxRight, '工具条最右控件应完整落在工具条内').toBeLessThanOrEqual(squeezed!.toolbarRight + 1)
    expect(squeezed!.minLeft, '工具条最左控件应完整落在工具条内').toBeGreaterThanOrEqual(squeezed!.toolbarLeft - 1)

    // 勾选态（右侧控制组多了批量操作段，最宽一态）同样不裁剪
    await page.locator('[data-testid="novel-list-select-all"]').click()
    await expect(page.locator('.list-toolbar-batch')).toBeVisible()
    const withBatch = await collect()
    expect(withBatch!.mainOverflow, '勾选态列表主区不应出现横向滚动').toBeLessThanOrEqual(2)
    expect(withBatch!.maxRight, '勾选态工具条最右控件应完整落在工具条内').toBeLessThanOrEqual(withBatch!.toolbarRight + 1)
  })
})