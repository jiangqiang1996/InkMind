/**
 * 列表窗滚动与分页口径 e2e
 *
 * 本组把「列表用滚动而非分页」这条决策钉成可执行的契约，防止后续以「列表太长」为由
 * 引入分页按钮。判断依据（各列表数据源的真实量级与既有上限）：
 * - 小说列表：listNovels 返回工作空间全部小说记录，无上限截断；创作工具的单人作品量在个位数到几十本，
 *   一次全量呈现才符合「挑一本打开」的启动器语义，分页只会把书藏在翻页后面；
 * - 过滤/排序（本轮新增）是对无界集合的原地收窄，不需要翻页；
 * - 仓库其余列表（会话历史 50、版本历史 50、命令面板 70vh 等）
 *   全部是带高度上限的滚动容器，出厂即无一处分页控件。
 *
 * 因此契约是：滚动容器存在、工具条粘顶可达、网格自身不产生第二条滚动轴。
 */
import { test, expect } from '@playwright/test'
import { closeElectronSession, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'

// 建书事务在冷缓存下会吃满默认 60s 预算（与 01-workspace 同款放宽）
test.setTimeout(180_000)

let session: ElectronSession

test.beforeAll(async () => {
  test.setTimeout(300_000)
  session = await launchElectronSession('list-scroll')
  // 造够多的卡片触发纵向滚动（网格列宽 280px，1280 宽下每行 3 张，10 张足够滚起来）。
  // 走 workspace.createNovel IPC 而非建书对话框：本组要的是 10 条列表记录，
  // 走 UI 要串 10 次「开对话框→填名→选类型→确认→等刷新」，冷缓存下必然顶爆 hook 预算；
  // 建书对话框自身的交互另有 01-workspace / ui-interaction-audit 覆盖
  await session.page.evaluate(async () => {
    for (let i = 0; i < 10; i++) {
      await window.inkmind.workspace.createNovel({ name: `滚动样本${i}` })
    }
  })
  await expect(session.page.locator('.novel-card')).toHaveCount(10, { timeout: 60_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.describe('列表用滚动而非分页', () => {
  test('主区是纵向滚动容器，卡片超出一屏时内容可达', async () => {
    await setViewport(session.app, session.page, { width: 1280, height: 720 })
    await session.page.waitForTimeout(300)
    const metrics = await session.page.evaluate(() => {
      const main = document.querySelector('.list-main') as HTMLElement | null
      if (!main) return null
      return {
        overflowY: getComputedStyle(main).overflowY,
        scrollHeight: main.scrollHeight,
        clientHeight: main.clientHeight,
      }
    })
    expect(metrics).toBeTruthy()
    expect(['auto', 'scroll']).toContain(metrics!.overflowY)
    // 内容确实超出容器（否则本用例是空转，滚动契约无意义）
    expect(metrics!.scrollHeight).toBeGreaterThan(metrics!.clientHeight)

    // 滚到底：最后一张卡片进入视口
    await session.page.evaluate(() => {
      const main = document.querySelector('.list-main') as HTMLElement
      main.scrollTop = main.scrollHeight
    })
    await expect(session.page.locator('.novel-card').last()).toBeInViewport({ timeout: 10_000 })
  })

  test('工具条粘顶：滚到列表深处仍能改查询（寻址入口不随内容滚走）', async () => {
    const toolbar = session.page.locator('.list-toolbar')
    await expect(toolbar).toBeInViewport()
    await session.page.evaluate(() => {
      const main = document.querySelector('.list-main') as HTMLElement
      main.scrollTop = main.scrollHeight
    })
    await session.page.waitForTimeout(200)
    // 仍占着容器顶部的可视带，没有随内容滚出
    await expect(toolbar).toBeInViewport()
    const box = await toolbar.boundingBox()
    expect(box!.y).toBeLessThan(120)

    // 粘顶状态下仍可输入并即时收窄
    await session.page.locator('[data-testid="novel-list-search"] input').fill('滚动样本3')
    await expect(session.page.locator('.novel-list-grid .novel-card')).toHaveCount(1)
    await session.page.locator('[data-testid="novel-list-search"] input').fill('')
    await expect(session.page.locator('.novel-list-grid .novel-card')).toHaveCount(10)
  })

  test('网格自身不产生第二条滚动轴（滚动只发生在主区一层）', async () => {
    const nested = await session.page.evaluate(() => {
      const scrollables: string[] = []
      const root = document.querySelector('.list-main') as HTMLElement
      root.querySelectorAll('*').forEach(el => {
        const style = getComputedStyle(el)
        const canScroll = el.scrollHeight > el.clientHeight + 1
        if (canScroll && (style.overflowY === 'auto' || style.overflowY === 'scroll')) {
          scrollables.push((el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/)[0] : el.tagName))
        }
      })
      return scrollables
    })
    expect(nested, `主区内不应再有可滚动子树：${nested.join(', ')}`).toEqual([])
  })

  test('界面无分页控件（分页会把书藏在翻页后，与启动器语义相悖）', async () => {
    await expect(session.page.locator('.novel-list .n-pagination')).toHaveCount(0)
    await expect(session.page.locator('.novel-list [class*="pagination"]')).toHaveCount(0)
  })
})
