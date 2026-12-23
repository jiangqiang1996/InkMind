/**
 * 列表窗交互契约 e2e
 *
 * 覆盖本轮交互优化的四条可观察契约（断言行为，不锁实现细节）：
 *   1. 卡片点击语义单一：点书名/点卡片空白都打开本书，重命名只走显式铅笔按钮
 *   2. 头部导入收敛为单一入口 + 来源下拉，两个来源各自可独立触发
 *   3. 工具条过滤与排序即时生效，过滤零命中有可回退出口
 *   4. 内容带在宽窗下收窄居中（副标题不再被推到窗口另一端）
 */
import { test, expect } from '@playwright/test'
import { closeElectronSession, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, importViaHeader, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

// 建书事务在冷缓存下会吃满默认 60s 预算（与 01-workspace 同款放宽）
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let ctx: ElectronSession

/** 清空工具条过滤（清空按钮的清除动作在过滤框自身，退出时统一复位） */
async function resetFilter(page: ElectronSession['page']) {
  const input = page.locator('[data-testid="novel-list-search"] input')
  await input.fill('')
}

/** 卡片可见计数（经网格容器口径，避免隐藏抽屉里的同名节点干扰） */
async function visibleCardCount(page: ElectronSession['page']): Promise<number> {
  return page.locator('.novel-list-grid .novel-card').count()
}

test.beforeAll(async () => {
  ctx = await launchElectronSession('list-ia')
  await createNovelViaUI(ctx.page, '交互契约甲', { author: '作者甲' })
  await createNovelViaUI(ctx.page, '交互契约乙', { author: '作者乙' })
  await createNovelViaUI(ctx.page, '交互契约丙', { author: '作者丙' })
  expect(await visibleCardCount(ctx.page)).toBe(3)
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
})

test.describe('卡片点击语义单一', () => {
  test('点书名打开本书（不掉进编辑态）', async () => {
    const card = ctx.page.locator('.novel-card').filter({ hasText: '交互契约甲' })
    const opened = ctx.app.waitForEvent('window')
    await card.locator('[data-testid^="novel-card-title-"]').click()
    const workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible()
    // 书名点击后编辑输入框不得出现（书名不再是改名入口）
    await expect(ctx.page.locator('[data-testid^="rename-novel-input-"]')).toHaveCount(0)
  })

  test('重命名只走显式铅笔按钮', async () => {
    // 卡片按书名过滤定位：改名进入编辑态后书名文本被输入框取代，
    // hasText 过滤会当场失配，故先取出书号，再一律用书号定位
    const card = ctx.page.locator('.novel-card').filter({ hasText: '交互契约乙' })
    const record = await card.locator('[data-testid^="novel-card-title-"]').getAttribute('data-testid')
    const novelId = record!.replace('novel-card-title-', '')
    const renameBtn = ctx.page.getByTestId(`rename-novel-${novelId}`)
    // 常态弱化可见（非悬停才显形）：触屏无 hover，悬停显形等于入口不存在
    await expect(renameBtn).toBeVisible()
    const opacity = await renameBtn.evaluate(el => getComputedStyle(el).opacity)
    expect(Number(opacity)).toBeGreaterThan(0)

    await renameBtn.click()
    const input = ctx.page.getByTestId(`rename-novel-input-${novelId}`)
    await expect(input).toBeVisible()
    await input.fill('交互契约乙改名')
    await input.press('Enter')
    await expect(ctx.page.locator('.novel-card').filter({ hasText: '交互契约乙改名' })).toBeVisible({ timeout: 10_000 })
    // 改名不打开新窗口：按钮 stop 冒泡生效
    const windowCount = await ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    await ctx.page.waitForTimeout(1_500)
    expect(await ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(windowCount)
  })
})

test.describe('头部导入单一入口', () => {
  test('两个导入来源收敛进同一入口的下拉', async () => {
    // 两个来源按钮不再常驻在头部（原先并排两个「导入」按钮）
    await expect(ctx.page.locator('.app-header').getByTestId('header-import-btn')).toBeVisible()
    await ctx.page.getByTestId('header-import-btn').click()
    // 下拉内两个来源同时可见，且各自带一句用途说明
    await expect(ctx.page.getByTestId('header-import-novel-btn')).toBeVisible()
    await expect(ctx.page.getByTestId('header-import-external-btn')).toBeVisible()
    const descs = await ctx.page.locator('.import-option-desc').allTextContents()
    expect(descs).toHaveLength(2)
    for (const text of descs) expect(text.trim().length).toBeGreaterThan(0)
    // 两行排布（名称一行、说明一行）：选项块必须纵向堆叠，且整块不溢出下拉面板
    // （选项节点是 h() 自绘 + 下拉 teleport 到 body，样式写 scoped 块会整块失效）
    const layout = await ctx.page.evaluate(() => {
      const option = document.querySelector('.import-option') as HTMLElement | null
      if (!option) return null
      const label = option.querySelector('.import-option-label') as HTMLElement
      const desc = option.querySelector('.import-option-desc') as HTMLElement
      const panel = option.closest('.n-dropdown-menu') as HTMLElement | null
      const opt = option.getBoundingClientRect()
      const panelRect = panel!.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(label)
      return {
        flexDirection: getComputedStyle(option).flexDirection,
        labelBottom: label.getBoundingClientRect().bottom,
        descTop: desc.getBoundingClientRect().top,
        optionRight: opt.right,
        panelRight: panelRect.right,
        panelLeft: panelRect.left,
        labelInkLeft: range.getBoundingClientRect().left,
      }
    })
    expect(layout).toBeTruthy()
    expect(layout!.flexDirection).toBe('column')
    expect(layout!.labelBottom).toBeLessThanOrEqual(layout!.descTop + 1)
    expect(layout!.optionRight).toBeLessThanOrEqual(layout!.panelRight + 1)
    // 菜单按按钮右缘对齐、不越过右缘的助手窄条：此前 placement="bottom-start" 下 naive 把
    // 宽于触发器的浮层改判为居中，菜单以按钮为中轴向两侧展开，实测右缘距窄条仅 2px、距窗口右缘 26px。
    // 定位在挂载后还会随字体就绪再同步一次，故此处按轮询收敛口径断言（不断言某一帧的姿态）
    const rightGapToTrigger = () => ctx.page.evaluate(() => {
      const panel = document.querySelector('.n-dropdown-menu')!.getBoundingClientRect()
      const trigger = document.querySelector('[data-testid="header-import-btn"]')!.getBoundingClientRect()
      return Math.round(Math.abs(panel.right - trigger.right))
    })
    await expect.poll(rightGapToTrigger, { message: '菜单右缘应与按钮右缘对齐' }).toBeLessThanOrEqual(1)
    const gapToRail = () => ctx.page.evaluate(() => {
      const panel = document.querySelector('.n-dropdown-menu')!.getBoundingClientRect()
      const rail = document.querySelector('.ga-fab')?.getBoundingClientRect()
      return rail && rail.width > 0 ? Math.round(rail.left - panel.right) : 999
    })
    await expect.poll(gapToRail, { message: '菜单右缘不得贴住右缘的助手窄条' }).toBeGreaterThanOrEqual(8)
    const rightGapToViewport = () => ctx.page.evaluate(() => {
      const panel = document.querySelector('.n-dropdown-menu')!.getBoundingClientRect()
      return Math.round(document.documentElement.clientWidth - panel.right)
    })
    await expect.poll(rightGapToViewport).toBeGreaterThanOrEqual(8)
    // 行体文案不贴面板左右缘：render 型选项在 naive 侧是裸 div，内衬须由应用补上
    // （此前实测文案墨迹与面板左缘同 x，两行文案贴住面板边）
    expect(layout!.labelInkLeft - layout!.panelLeft, '选项文案应有横向内衬').toBeGreaterThanOrEqual(4)
    // 悬停反馈：裸 div 没有 naive 的悬停底，行体自行给（不悬停时底透明）
    const bgIdle = await ctx.page.getByTestId('header-import-novel-btn').evaluate(el => getComputedStyle(el).backgroundColor)
    await ctx.page.getByTestId('header-import-novel-btn').hover()
    await expect.poll(
      () => ctx.page.getByTestId('header-import-novel-btn').evaluate(el => getComputedStyle(el).backgroundColor),
    ).not.toBe(bgIdle)
    await ctx.page.keyboard.press('Escape')
  })

  test('剧本页签同样有导入入口，只保留作品包来源', async () => {
    await ctx.page.getByTestId('list-kind-tab-screenplay').click()
    // 包导入两页签共用（包内 manifest 自带作品类型），不再按小说页签隐藏整个入口
    await expect(ctx.page.locator('.app-header').getByTestId('header-import-btn')).toBeVisible()
    await ctx.page.getByTestId('header-import-btn').click()
    await expect(ctx.page.getByTestId('header-import-novel-btn')).toBeVisible()
    // 外部稿件导入只服务小说：剧本页签不出现该来源
    await expect(ctx.page.getByTestId('header-import-external-btn')).toHaveCount(0)
    await ctx.page.keyboard.press('Escape')
    await ctx.page.getByTestId('list-kind-tab-novel').click()
  })

  test('选「导入外部小说」唤起外部导入弹窗', async () => {
    await importViaHeader(ctx.page, 'external')
    const dialog = ctx.page.getByTestId('import-dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByTestId('import-dialog-cancel-btn').click()
    await expect(dialog).toBeHidden()
  })
})

test.describe('工具条过滤与排序', () => {
  test('按书名过滤即时收窄，零命中有回退出口', async () => {
    await resetFilter(ctx.page)
    await ctx.page.locator('[data-testid="novel-list-search"] input').fill('交互契约丙')
    await expect(ctx.page.locator('.novel-list-grid .novel-card')).toHaveCount(1)
    await expect(ctx.page.locator('.novel-list-grid .novel-card').first()).toContainText('交互契约丙')
    // 计数文案区分「筛出 / 共」
    await expect(ctx.page.getByTestId('novel-list-count')).toContainText('/')

    await ctx.page.locator('[data-testid="novel-list-search"] input').fill('不存在的关键词')
    await expect(ctx.page.locator('.novel-list-grid .novel-card')).toHaveCount(0)
    const noResult = ctx.page.locator('.list-no-result')
    await expect(noResult).toBeVisible()
    await noResult.getByRole('button').click()
    // 清空后回到全量
    await expect(ctx.page.locator('.novel-list-grid .novel-card')).toHaveCount(3)
  })

  test('按作者名过滤命中', async () => {
    await ctx.page.locator('[data-testid="novel-list-search"] input').fill('作者乙')
    await expect(ctx.page.locator('.novel-list-grid .novel-card')).toHaveCount(1)
    await expect(ctx.page.locator('.novel-list-grid .novel-card').first()).toContainText('作者乙')
    await resetFilter(ctx.page)
  })

  test('过滤与排序叠加：过滤先收窄、排序再重排', async () => {
    await ctx.page.locator('[data-testid="novel-list-search"] input').fill('交互契约')
    await expect(ctx.page.locator('.novel-list-grid .novel-card')).toHaveCount(3)
    // 切「书名」档：三本按书名升序（分段控件 → 单击目标档位；组根 novel-list-sort 仍是定位锚点）
    await expect(ctx.page.getByTestId('novel-list-sort')).toHaveAttribute('role', 'radiogroup')
    await ctx.page.getByTestId('novel-list-sort-name').click()
    await expect(ctx.page.getByTestId('novel-list-sort-name')).toHaveAttribute('aria-checked', 'true')
    await ctx.page.waitForTimeout(200)
    const names = (await ctx.page.locator('.novel-list-grid .novel-card [data-testid^="novel-card-title-"]').allTextContents())
      .map(t => t.trim())
    expect(names).toHaveLength(3)
    // 书名档的中文排序口径是 zh-CN 本地化比较（与 utils/novel-list 的 compareName 同源），
    // 不能拿默认码位序 sort() 当期望——两者对中文的先后判定不同
    const expected = [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'))
    expect(names).toEqual(expected)
    await resetFilter(ctx.page)
  })
})

test.describe('内容带宽窗收窄', () => {
  test('2K 宽窗下内容带居中收窄，标题与副标题读作一句', async () => {
    await setViewport(ctx.app, ctx.page, { width: 2560, height: 1440 })
    const metrics = await ctx.page.evaluate(() => {
      const content = document.querySelector('.list-content') as HTMLElement | null
      const main = document.querySelector('.list-main') as HTMLElement | null
      const h1 = document.querySelector('.page-intro h1') as HTMLElement | null
      const p = document.querySelector('.page-intro p') as HTMLElement | null
      if (!content || !main || !h1 || !p) return null
      const c = content.getBoundingClientRect()
      const m = main.getBoundingClientRect()
      const t = h1.getBoundingClientRect()
      const s = p.getBoundingClientRect()
      return {
        contentWidth: c.width,
        mainWidth: m.width,
        contentLeft: c.left,
        mainLeft: m.left,
        mainRight: m.right,
        h1Right: t.right,
        pLeft: s.left,
        introRight: s.right,
      }
    })
    expect(metrics).toBeTruthy()
    // 内容带比主区窄（宽窗下不再横跨整屏）
    expect(metrics!.contentWidth).toBeLessThan(metrics!.mainWidth)
    // 左右留白对称（居中）
    const leftGap = metrics!.contentLeft - metrics!.mainLeft
    const rightGap = metrics!.mainRight - (metrics!.contentLeft + metrics!.contentWidth)
    expect(Math.abs(leftGap - rightGap)).toBeLessThanOrEqual(2)
    // 副标题紧跟标题（间距在一两个 token 内），不再被推到内容带另一端
    const h1ToP = metrics!.pLeft - metrics!.h1Right
    expect(h1ToP, '副标题应紧邻标题右侧').toBeGreaterThanOrEqual(0)
    expect(h1ToP, '副标题不应被推到内容带另一端').toBeLessThan(64)
  })

  test('窄窗（1280）下内容带不产生横向溢出', async () => {
    await resetFilter(ctx.page)
    // 溢出扫描只覆盖应用自身的内容根：naive 的下拉/浮层挂在 body 下（.v-binder-follower-content），
    // 它们是瞬态浮层不是页面布局，留在视口右缘之外属正常，纳入扫描会得到假阳性
    await ctx.page.evaluate(() => {
      const el = document.querySelector('.n-base-select-option')
      if (el) (el.closest('.n-base-select') as HTMLElement | null)?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await ctx.page.keyboard.press('Escape')
    await setViewport(ctx.app, ctx.page, { width: 1280, height: 720 })
    await ctx.page.waitForTimeout(400)
    const report = await ctx.page.evaluate(() => {
      const vw = document.documentElement.clientWidth
      const appRoot = document.getElementById('app') ?? document.body
      const offenders: string[] = []
      appRoot.querySelectorAll('*').forEach(el => {
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.right > vw + 1) {
          const cls = typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''
          offenders.push(el.tagName.toLowerCase() + cls)
        }
      })
      return { vw, scrollW: document.documentElement.scrollWidth, offenders: offenders.slice(0, 5) }
    })
    expect(report.offenders, `横向溢出元素：${report.offenders.join(', ')}`).toEqual([])
    expect(report.scrollW).toBeLessThanOrEqual(report.vw)
  })

  test('内容带宽度上限来自常量（宽窗下不无限拉伸）', async () => {
    await setViewport(ctx.app, ctx.page, { width: 2560, height: 1440 })
    const maxWidth = await ctx.page.evaluate(() => {
      const el = document.querySelector('.list-content') as HTMLElement | null
      return el ? parseFloat(getComputedStyle(el).maxWidth) : null
    })
    expect(maxWidth).toBeTruthy()
    const actual = await ctx.page.evaluate(() =>
      (document.querySelector('.list-content') as HTMLElement).getBoundingClientRect().width
    )
    // 实际宽度不超过声明上限（1320px 常量），即宽窗下确实收窄
    expect(actual).toBeLessThanOrEqual(maxWidth! + 1)
    expect(actual).toBeLessThan(2560)
  })
})
