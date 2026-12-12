/**
 * 全局查找/替换 E2E 冒烟（IDEA Find in Files，Ctrl+Shift+F / Ctrl+Shift+R）。
 *
 * 覆盖设计契约的端到端链路：
 * - 快捷键打开非模态弹出面板
 * - 即输即搜出分组结果，作用域为左侧目录树可见的 .md/.txt
 * - Enter 跳转开标签
 * - Ctrl+Shift+R 替换 → 磁盘内容变更 + 结果计数
 *
 * 前置：npm run build（Playwright 针对 out/ 运行）。
 */
import { test, expect } from '@playwright/test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, type ElectronSession } from './helpers/electron-session'

test.describe('全局查找替换', () => {
  let session: ElectronSession

  test.beforeAll(async () => {
    session = await launchElectronSession('global-search')
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('Ctrl+Shift+F 搜索分组结果 → Enter 跳转 → Ctrl+Shift+R 替换落盘', async () => {
    const listPage = session.page
    const created = await listPage.evaluate(async () =>
      await window.inkmind.workspace.createNovel({ name: '全局搜索小说' })
    )
    // 书号解耦：目录名=随机 ID，路径以创建结果回传值为准
    const novelPath = created.novel.path
    await expect.poll(() => existsSync(novelPath), { timeout: 10_000 }).toBe(true)
    await listPage.reload()

    const card = listPage.locator('.novel-card', { hasText: '全局搜索小说' }).first()
    const opened = session.app.waitForEvent('window')
    await card.getByRole('button', { name: '打开' }).click()
    const page = await opened
    const sidebar = page.locator('.workspace-sidebar')
    await expect(sidebar).toBeVisible()
    await expect(sidebar.locator('.file-tree-node').first()).toBeVisible({ timeout: 10_000 })

    // 两个正文文件各含一处「墨灵」，验证分组与多文件替换（新契约：createEntry 名字原样落盘，须自带扩展名）
    await page.evaluate(async () => {
      await window.inkmind.editor.createEntry({ parentPath: '正文', name: '第一章.txt', type: 'file' })
      await window.inkmind.editor.createEntry({ parentPath: '正文', name: '第二章.txt', type: 'file' })
      await window.inkmind.editor.writeFile({ filePath: '正文/第一章.txt', content: '墨灵 awakening 第一章' })
      await window.inkmind.editor.writeFile({ filePath: '正文/第二章.txt', content: '墨灵 沉睡 第二章' })
    })
    const fileA = join(novelPath, '正文', '第一章.txt')
    await expect.poll(() => existsSync(fileA), { timeout: 10_000 }).toBe(true)
    await page.reload()
    await expect(sidebar.locator('.file-tree-node').first()).toBeVisible({ timeout: 10_000 })

    // 1. Ctrl+Shift+F 打开全局查找面板
    await page.locator('.workspace-center').click()
    await page.keyboard.press('Control+Shift+f')
    const panel = page.locator('.global-search-panel')
    await expect(panel).toBeVisible()

    // 2. 输入 query → 即输即搜出分组结果（正文 2 个文件）
    const queryInput = panel.locator('input[aria-label="查找内容"]')
    await queryInput.fill('墨灵')
    await expect(panel.locator('.gsp-match')).toHaveCount(2, { timeout: 10_000 })
    await expect(panel.locator('.gsp-status')).toContainText('2 个匹配')
    await expect(panel.locator('.gsp-group-name')).toContainText('正文')

    // 3. Enter 跳转：开标签、面板关闭；焦点归还编辑器（面板是普通浮层，无原生焦点还原）
    await queryInput.press('Enter')
    await expect(panel).toBeHidden()
    await expect(page.locator('.file-tab-name').first()).toBeVisible()
    await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('.cm-editor'))), { timeout: 5_000 }).toBe(true)

    // 4. Ctrl+F 文件内查找（CM6 自定义面板）：跳转后焦点在编辑器，
    //    Mod-f 由 inkSearchKeymap 处理 → 面板出现、计数、Esc 关闭
    await page.keyboard.press('Control+f')
    const inlinePanel = page.locator('.ink-search-panel')
    await expect(inlinePanel).toBeVisible()
    const inlineInput = inlinePanel.locator('.isp-input').first()
    await expect(inlineInput).toBeFocused()
    // 「墨灵」两文件各含一处：Enter 跳转的目标文件（readTree 自然序，第一章在前）必含此串，count 恒 1/1
    await inlineInput.fill('墨灵')
    // Enter 导航到首个命中：计数从 0/1（选区不在命中内）变 1/1
    await inlineInput.press('Enter')
    await expect(inlinePanel.locator('.isp-count')).toHaveText('1/1')
    await inlineInput.press('Escape')
    await expect(inlinePanel).toBeHidden()

    // 5. Ctrl+Shift+R 打开替换面板 → 替换 → 磁盘变更 + 计数
    await page.keyboard.press('Control+Shift+r')
    await expect(panel).toBeVisible()
    const replaceQuery = panel.locator('input[aria-label="查找内容"]')
    await replaceQuery.fill('墨灵')
    await expect(panel.locator('.gsp-match')).toHaveCount(2, { timeout: 10_000 })
    const replaceInput = panel.locator('input[aria-label="替换内容"]')
    await replaceInput.fill('玄灵')
    // 替换框回车不得跳转并关闭面板（旧实现把查找框的 Enter 语义套到全部文本输入框）：
    // 面板保持打开、命中未跳转，替换意图仍在
    await replaceInput.press('Enter')
    await expect(panel).toBeVisible()
    await expect.poll(async () => readFile(fileA, 'utf-8'), { timeout: 5_000 }).toContain('墨灵')
    // 行2 计数反映勾选文件命中总数（两文件默认勾选）
    await expect(panel.locator('.gsp-primary')).toContainText('全部替换 (2)')
    await panel.locator('.gsp-primary').click()

    // 替换飞行遮罩出现后消失，结果报告或成功提示；焦点不得落到 body（遮罩移除后的焦点归还）
    await expect(page.locator('.replace-overlay')).toBeHidden({ timeout: 10_000 })
    await expect.poll(() => page.evaluate(() => document.activeElement !== document.body && Boolean(document.activeElement)), { timeout: 5_000 }).toBe(true)
    await expect.poll(async () => readFile(fileA, 'utf-8'), { timeout: 10_000 }).toContain('玄灵')
    const fileB = join(novelPath, '正文', '第二章.txt')
    await expect.poll(async () => readFile(fileB, 'utf-8'), { timeout: 10_000 }).toContain('玄灵')
  })
})
