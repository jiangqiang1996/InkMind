/**
 * 侧边栏文件树搜索键盘导航 E2E 测试。
 *
 * 覆盖：useTreeSearch 接入 EditorLayout 后的完整交互链路：
 * 输入过滤 → ArrowDown/ArrowUp 移动激活高亮 → Enter 打开激活文件 → Escape 清空恢复全树。
 * 设计依据：composables/useTreeSearch.ts（纯过滤 + 键盘导航）。
 */
import { test, expect } from '@playwright/test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, type ElectronSession } from './helpers/electron-session'
import { NOVEL_DIRS } from './helpers/workspace'

test.describe('树搜索键盘导航', () => {
  let session: ElectronSession

  test.beforeAll(async () => {
    session = await launchElectronSession('tree-search-keynav')
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('键盘导航：过滤 → 高亮移动 → Enter 打开 → Escape 清空', async () => {
    const listPage = session.page
    const created = await listPage.evaluate(async () =>
      await window.inkmind.workspace.createNovel({ name: '树搜索键导小说' })
    )
    // 验证磁盘状态已持久化再重载，避免后续断言在错误位置失败（书号解耦：路径取回传值）
    const novelPath = created.novel.path
    await expect.poll(() => existsSync(novelPath), { timeout: 10_000 }).toBe(true)
    await listPage.reload()

    const card = listPage.locator('.novel-card', { hasText: '树搜索键导小说' }).first()
    await expect(card).toBeVisible()

    const opened = session.app.waitForEvent('window')
    await card.getByRole('button', { name: '打开' }).click()
    const page = await opened
    const sidebar = page.locator('.workspace-sidebar')
    await expect(sidebar).toBeVisible()
    await expect(sidebar.locator('.file-tree-node').first()).toBeVisible({ timeout: 10_000 })

    // 创建两个可命中的真实文件（新契约：初始目录为空，且 createEntry 名字原样落盘须自带扩展名）。
    // 必须两个匹配才能验证方向键「移动」：单匹配时 (0+1)%1=0 索引不动，断言恒真（无鉴别力）。
    // 树内排序为自然序（file-ops.ts buildSubTree → compareNaturalName，文本段 zh-CN 拼音序）：主线索甲(jiǎ) 排在 主线索乙(yǐ) 前
    await page.evaluate(async () => {
      await window.inkmind.editor.createEntry({ parentPath: '总纲', name: '主线索甲.md', type: 'file' })
      await window.inkmind.editor.createEntry({ parentPath: '总纲', name: '主线索乙.md', type: 'file' })
    })
    // 等待文件落盘后再重载
    const seedFileA = join(novelPath, '总纲', '主线索甲.md')
    const seedFileB = join(novelPath, '总纲', '主线索乙.md')
    await expect.poll(() => existsSync(seedFileA) && existsSync(seedFileB), { timeout: 10_000 }).toBe(true)
    await page.reload()
    await expect(sidebar.locator('.file-tree-node').first()).toBeVisible({ timeout: 10_000 })

    // 1. 输入过滤词：树只剩「总纲」目录与两个匹配文件
    const searchInput = sidebar.locator('.sidebar-search input')
    const treeNodes = sidebar.locator('.file-tree-node')
    await searchInput.click()
    await searchInput.fill('主线索')
    await expect.poll(async () => (await treeNodes.allTextContents()).join('\n')).toContain('主线索甲.md')
    await expect.poll(async () => (await treeNodes.allTextContents()).join('\n')).toContain('主线索乙.md')
    // 其余顶层目录被过滤隐藏
    await expect.poll(async () => (await treeNodes.allTextContents()).join('\n')).not.toContain('正文')

    // 2. 查询生效后 activeIndex=0，首个匹配（主线索甲）即高亮（is-search-active）
    const activeNodes = sidebar.locator('.file-tree-node.is-search-active')
    await expect.poll(async () => (await activeNodes.allTextContents()).join('\n')).toContain('主线索甲.md')

    // 3. ArrowDown：激活高亮移动到第二个匹配（环绕语义 (0+1)%2=1，useTreeSearch.ts:99）
    await searchInput.press('ArrowDown')
    await expect.poll(async () => (await activeNodes.allTextContents()).join('\n')).toContain('主线索乙.md')
    await expect.poll(async () => (await activeNodes.allTextContents()).join('\n')).not.toContain('主线索甲.md')

    // 4. ArrowUp：高亮移回首个匹配（兑现头注释的 ArrowUp 覆盖声明）
    await searchInput.press('ArrowUp')
    await expect.poll(async () => (await activeNodes.allTextContents()).join('\n')).toContain('主线索甲.md')

    // 5. Enter：打开激活文件，出现标签页（toHaveText 自动重试等待标签出现）
    await searchInput.press('Enter')
    await expect(page.locator('.file-tab-name')).toHaveText('主线索甲.md')

    // 6. Escape：清空搜索并恢复完整树
    await searchInput.click()
    await searchInput.fill('总')
    await searchInput.press('Escape')
    await expect(searchInput).toHaveValue('')
    // 恢复全树：全部顶层目录节点重新可见（真实树 = createNovel 初始目录，helpers/workspace NOVEL_DIRS）
    for (const top of NOVEL_DIRS) {
      await expect(sidebar.locator('.file-tree-node', { hasText: top }).first()).toBeVisible()
    }
  })
})
