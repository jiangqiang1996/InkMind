import { expect, test, type Locator } from '@playwright/test'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { launchElectronSession, closeElectronSession, VISUAL_VIEWPORT, setViewport, e2eResultsRoot } from './helpers/electron-session'
import { createNovelViaUI } from './helpers/workspace'
import { mockAppDialogs, restoreAppDialogs } from './helpers/native-dialogs'
import { expandVersionDrawer } from './helpers/editor-nav'

/** 即便元素有尺寸，仍可能被父级 overflow 或相邻面板遮住。检查实际点击目标。 */
async function expectReachable(button: Locator) {
  await expect.poll(() => button.evaluate(el => {
    const r = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  }), { timeout: 2500 }).toBe(true)
}

test('长文件名与多份附件不能挤出移除和发送按钮', async () => {
  const session = await launchElectronSession('layout-attachments', {}, {}, { viewport: VISUAL_VIEWPORT })
  const { page, app } = session
  try {
    await page.locator('.ga-fab').click()
    const panel = page.locator('.ga-panel')
    const handle = page.getByTestId('ga-resize-handle')
    for (let i = 0; i < 9; i++) await handle.press('ArrowRight')
    const tags = panel.locator('.chat-composer-scope .n-tag')
    for (let i = 0; i < 12; i++) {
      const file = join(session.workspaceRoot, '很长的参考文件名'.repeat(7) + i + '.txt')
      await writeFile(file, '参考资料')
      await mockAppDialogs(app, null, [file])
      await panel.locator('[aria-label="添加外部文件"]').click()
      await expect(tags).toHaveCount(i + 1)
    }
    await panel.locator('textarea').fill('对照附件整理提纲')
    await page.screenshot({ path: join(e2eResultsRoot, 'long-attachments.png'), animations: 'disabled' })
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await expectReachable(panel.locator('.send-btn'))
    expect(await panel.locator('.chat-message-list').evaluate(el => el.clientHeight)).toBeGreaterThan(150)
    await expectReachable(panel.locator('[aria-label="添加外部文件"]'))
    await tags.last().locator('.n-tag__close').click()
    await expect(tags).toHaveCount(11)
  } finally {
    await restoreAppDialogs(app)
    await closeElectronSession(session)
  }
})

test('版本历史拉高并输入多行时，助手仍能读消息和发送', async () => {
  const session = await launchElectronSession('layout-history', {}, {}, { viewport: VISUAL_VIEWPORT })
  const { page, app } = session
  try {
    await createNovelViaUI(page, '山海行记'.repeat(7))
    const opened = app.waitForEvent('window')
    await page.locator('.novel-card').first().getByRole('button', { name: '打开' }).click()
    const editor = await opened
    await expect(editor.locator('.workspace-shell')).toBeVisible()
    await setViewport(app, editor, VISUAL_VIEWPORT)
    const panel = editor.locator('.workspace-panel')
    await panel.locator('textarea').fill('请整理下列时间线。\n'.repeat(12).trim())
    await expandVersionDrawer(editor)
    const grip = editor.locator('.resize-handle--top')
    for (let i = 0; i < 9; i++) await grip.press('ArrowUp')
    await expectReachable(panel.locator('.send-btn'))
    await panel.locator('textarea').press('End')
    await editor.screenshot({ path: join(e2eResultsRoot, 'editor-history.png'), animations: 'disabled' })
    await expectReachable(panel.locator('.chat-approval-select'))
    await expectReachable(panel.locator('.chat-composer-thinking .n-select'))
    await expectReachable(panel.locator('.chat-composer-scope-actions button').last())
    expect(await panel.locator('.chat-message-list').evaluate(el => el.clientHeight)).toBeGreaterThan(48)
    expect(await panel.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
    await panel.locator('textarea').fill('/')
    const commands = panel.getByRole('listbox', { name: '命令与技能提示' })
    await expect(commands).toBeVisible()
    await expectReachable(commands.getByRole('option').first())
  } finally {
    await closeElectronSession(session)
  }
})
