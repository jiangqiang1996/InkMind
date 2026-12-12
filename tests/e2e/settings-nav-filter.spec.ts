/**
 * 设置导航过滤 e2e
 *
 * 本轮新增的可观察契约：设置窗全部面板可经侧栏过滤框检索，零命中有明确空态，
 * 过滤框自身常驻不随清单滚动。全量计数从 constants 真源派生（settings.ui.nav.items 的
 * 键集 = 面板全集，与 SettingsNav 的 NAV_META 由编译期穷尽保证同步）——硬编码数字会随
 * 新增面板再次漂移。
 */
import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'

test.setTimeout(120_000)

/** 面板全集计数（真源 defaults/constants.json settings.ui.nav.items 的键数） */
const NAV_ITEM_COUNT = Object.keys(
  (JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'defaults', 'constants.json'), 'utf8')) as {
    settings: { ui: { nav: { items: Record<string, string> } } }
  }).settings.ui.nav.items,
).length

let session: ElectronSession
let settingsPage: ElectronSession['page']

/** 打开设置窗并等待导航就绪 */
async function openSettings(): Promise<ElectronSession['page']> {
  const existing = session.app.windows().find(w => w.url().includes('/settings'))
  if (existing) return existing
  const opened = session.app.waitForEvent('window')
  await session.page.bringToFront()
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  return opened
}

test.beforeAll(async () => {
  session = await launchElectronSession('settings-nav-filter')
  settingsPage = await openSettings()
  await expect(settingsPage.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.describe('设置导航过滤', () => {
  test(`全量态呈现 ${NAV_ITEM_COUNT} 项面板`, async () => {
    await expect(settingsPage.locator('.settings-nav-item')).toHaveCount(NAV_ITEM_COUNT)
  })

  /** 过滤框（n-input 的 data-testid 落在根 div 上，需下钻到真实 input 才能 fill） */
  const filterInput = () => settingsPage.locator('[data-testid="settings-nav-filter"] input')

  test('按标签过滤收窄到命中项', async () => {
    await filterInput().fill('技能')
    const items = settingsPage.locator('.settings-nav-item')
    await expect(items).toHaveCount(1)
    await expect(items.first()).toHaveText('技能管理')
    // 命中项所属分组的标题随结果一起呈现
    await expect(settingsPage.locator('.settings-nav-group-title').first()).toBeVisible()
  })

  test('过滤跨分组：命中多组时各组标题都在', async () => {
    await filterInput().fill('代理')
    const labels = await settingsPage.locator('.settings-nav-item').allTextContents()
    // 「代理配置 / 自定义代理 / 代理指令 / 代理快捷建议」分属两个分组
    expect(labels.length).toBeGreaterThanOrEqual(2)
    const groups = await settingsPage.locator('.settings-nav-group-title').allTextContents()
    expect(groups.length).toBeGreaterThanOrEqual(2)
  })

  test('零命中呈现空态，清空后回到全量', async () => {
    await filterInput().fill('绝对不存在的设置项')
    await expect(settingsPage.locator('.settings-nav-item')).toHaveCount(0)
    await expect(settingsPage.getByTestId('settings-nav-no-result')).toBeVisible()
    // 过滤框常驻：清单零命中时它仍在（寻址入口不得随结果一起消失）
    await expect(settingsPage.locator('[data-testid="settings-nav-filter"]')).toBeVisible()
    await filterInput().fill('')
    await expect(settingsPage.locator('.settings-nav-item')).toHaveCount(NAV_ITEM_COUNT)
  })

  test('过滤态下点击命中项仍能切换面板', async () => {
    await filterInput().fill('用量')
    const item = settingsPage.locator('.settings-nav-item').first()
    await expect(item).toHaveText('用量统计')
    await item.click()
    await expect(settingsPage.locator('.settings-nav-item.active')).toHaveText('用量统计')
    await filterInput().fill('')
  })

  test('过滤框常驻在清单滚动区之外（滚动不带走寻址入口）', async () => {
    // 清单区可独立滚动，过滤框留在侧栏顶：滚到深处仍能改查询
    const geometry = await settingsPage.evaluate(() => {
      const filter = document.querySelector('.settings-nav-filter') as HTMLElement | null
      const scroll = document.querySelector('.settings-nav-scroll') as HTMLElement | null
      if (!filter || !scroll) return null
      return { filterTop: filter.getBoundingClientRect().top, scrollTop: scroll.getBoundingClientRect().top }
    })
    expect(geometry).toBeTruthy()
    // 过滤框在滚动区之上（top 更小），二者不同盒
    expect(geometry!.filterTop).toBeLessThan(geometry!.scrollTop)
  })
})
