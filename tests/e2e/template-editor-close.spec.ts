/**
 * 专项 E2E：编辑模板弹窗取消关闭时，卡片内容不得先于退场动画卸载（空壳卡片闪烁）。
 *
 * 覆盖修复：关闭请求仅置 editorVisible=false，草稿延到 @after-leave 才清空——退场动画期间
 * `v-if="draft"` 的表单内容保持挂载，卡片不会塌缩成空壳再淡出。
 * 监控方式对齐 save-tree-no-flicker.spec.ts：MutationObserver 记录退场期间
 * 对话框仍连接在文档中却丢失 `.template-editor` 的时刻。
 */
import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

interface CloseMonitorWindow extends Window {
  __editorCloseMonitor?: { getResult: () => { emptyCardSeen: boolean } }
}

test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let session: ElectronSession
let workspace: Page

test.beforeAll(async () => {
  session = await launchElectronSession('template-editor-close')
  await createNovelViaUI(session.page, `模板闪烁验证-${Date.now()}`)
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').first().click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('取消编辑模板：退场动画期间卡片内容保持挂载（无空壳闪烁）', async () => {
  const panel = workspace.locator('section[aria-label="流水线工坊"]')
  if (!(await panel.isVisible().catch(() => false))) {
    await workspace.locator('.topbar-btn[title="流水线"]').click()
  }
  await expect(panel).toBeVisible()

  // 模板管理器入口：流水线工坊编排视图工具条上的「管理模板」
  await panel.getByRole('button', { name: '管理模板' }).click()
  const manager = workspace.getByRole('dialog', { name: '流水线模板' })
  await expect(manager).toBeVisible()
  await manager.getByRole('button', { name: '新建模板' }).click()

  const editor = workspace.getByRole('dialog', { name: '模板编辑器' })
  await expect(editor).toBeVisible()
  await expect(editor.locator('.template-editor')).toBeVisible()
  // 等待进场动画落定后再装监控：进场期间的插入 mutation 不应计入退场判定
  await expect.poll(() => editor.evaluate(element => getComputedStyle(element).transform)).toBe('none')

  // 制造未保存变更：取消时走「放弃编辑」二次确认（与真实误触路径一致）
  await editor.locator('.template-editor-field').filter({ hasText: '名称' }).locator('input').fill('闪烁验证模板')

  await editor.evaluate((el) => {
    const w = window as unknown as CloseMonitorWindow
    let emptyCardSeen = false
    const observer = new MutationObserver(() => {
      // 仅在对话框仍挂载于文档时判定：after-leave 后的整体卸载（子节点先移除）属正常收尾
      if (el.isConnected && !el.querySelector('.template-editor')) emptyCardSeen = true
    })
    observer.observe(el, { childList: true, subtree: true })
    w.__editorCloseMonitor = { getResult: () => { observer.disconnect(); return { emptyCardSeen } } }
  })

  await editor.getByRole('button', { name: '取消', exact: true }).click()
  const confirmDialog = workspace.locator('[role="dialog"]').filter({ hasText: '放弃编辑' })
  await expect(confirmDialog).toBeVisible()
  await confirmDialog.getByRole('button', { name: '放弃' }).click()

  // 退场动画结束后读取监控结果：期间卡片若塌缩成空壳，emptyCardSeen 会被置真
  await expect(editor).toBeHidden({ timeout: 10_000 })
  const result = await workspace.evaluate(() =>
    (window as unknown as CloseMonitorWindow).__editorCloseMonitor?.getResult())
  expect(result).toEqual({ emptyCardSeen: false })
  expect(session.consoleErrors).toEqual([])
})