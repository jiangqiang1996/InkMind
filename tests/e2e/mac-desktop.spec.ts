import { expect, test } from '@playwright/test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createNovelViaUI } from './helpers/workspace'
import { closeElectronSession, launchElectronSession, e2eResultsRoot, VISUAL_VIEWPORT, setViewport, type ElectronSession } from './helpers/electron-session'

test('Mac 应用菜单能打开设置，退出会等待未保存窗口放行', async () => {
  test.skip(process.platform !== 'darwin', '仅 macOS 有原生应用菜单')
  const session = await launchElectronSession('mac-menu')
  const { app, page } = session
  try {
    const opened = app.waitForEvent('window', { timeout: 10_000 })
    await app.evaluate(({ Menu, BrowserWindow }) => {
      const settings = Menu.getApplicationMenu()?.items[0]?.submenu?.items.find(item => item.accelerator === 'Cmd+,')
      if (!settings) throw new Error('找不到设置菜单')
      settings.click(undefined, BrowserWindow.getFocusedWindow() ?? undefined, {})
    })
    const settings = await opened
    await expect(settings).toHaveURL(/#\/settings$/)
    await settings.evaluate(() => {
      window.addEventListener('beforeunload', event => {
        document.body.dataset.quitChecked = 'yes'
        event.preventDefault()
        event.returnValue = false
      }, { once: true })
    })
    await app.evaluate(({ app }) => app.quit())
    await expect(settings.locator('body')).toHaveAttribute('data-quit-checked', 'yes')
    expect(page.isClosed()).toBe(false)
    const closed = app.waitForEvent('close', { timeout: 10_000 })
    await settings.evaluate(() => window.close())
    await closed
  } finally {
    await closeElectronSession(session)
  }
})

async function clickMenu({ app }: ElectronSession, id: string) {
  await expect.poll(() => app.evaluate(({ Menu }, key) =>
    Menu.getApplicationMenu()?.getMenuItemById(key)?.enabled, id)).toBe(true)
  await app.evaluate(({ Menu, BrowserWindow }, key) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(key)
    if (!item?.enabled) throw new Error('菜单未启用 ' + key)
    item.click(undefined, BrowserWindow.getFocusedWindow() ?? undefined, {})
  }, id)
}

test('Mac 菜单随当前窗口切换，助手空态和设置导航在最小窗口中保持对齐', async () => {
  test.skip(process.platform !== 'darwin', '仅 macOS 有原生应用菜单')
  const session = await launchElectronSession('mac-ui', {}, {}, { viewport: VISUAL_VIEWPORT })
  const { app, page } = session
  try {
    await page.bringToFront()
    await clickMenu(session, 'toggle-panel')
    const panel = page.locator('.ga-panel')
    await expect(panel.locator('.chat-empty-suggestions button')).toHaveCount(3)
    await expect(panel).toHaveCSS('overflow', 'hidden')
    await page.screenshot({ path: join(e2eResultsRoot, 'mac-assistant.png'), animations: 'disabled', scale: 'css' })
    const list = panel.locator('.chat-message-list')
    expect(await list.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
    const model = await panel.locator('.session-model-select').boundingBox()
    const thinking = await panel.locator('.chat-composer-thinking .n-select').boundingBox()
    expect(model?.x).toBe(thinking?.x)
    expect(model?.width).toBe(thinking?.width)
    // 模拟用户将默认面板收窄至 440px，检查第二种外观和窄栏下的排版。
    const handle = page.getByTestId('ga-resize-handle')
    // 使用键盘步进避免真实指针位置干扰。鼠标拖动与持久化另由 global-assistant-panel 覆盖。
    for (let step = 0; step < 5; step++) await handle.press('ArrowRight')
    await expect(handle).toHaveAttribute('aria-valuenow', '440')
    await expect.poll(async () => Math.abs((await panel.boundingBox())!.width - 440)).toBeLessThan(2)
    expect(await list.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
    await page.mouse.move(100, 200)
    await page.screenshot({ path: join(e2eResultsRoot, 'mac-assistant-440.png'), animations: 'disabled', scale: 'css' })
    const theme = await page.locator('html').getAttribute('data-theme')
    await clickMenu(session, 'toggle-theme')
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', theme!)
    await page.screenshot({ path: join(e2eResultsRoot, 'mac-assistant-alt.png'), animations: 'disabled', scale: 'css' })
    await clickMenu(session, 'toggle-theme')
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme!)
    await clickMenu(session, 'toggle-panel')
    await expect(panel).toBeHidden()
    await clickMenu(session, 'new-work')
    const dialog = page.getByRole('dialog').first()
    await expect(dialog).toBeVisible()
    await clickMenu(session, 'toggle-panel')
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden()
    await expect(panel).toBeHidden()

    const opened = app.waitForEvent('window')
    await page.evaluate(() => window.inkmind.workspace.showSettings())
    const settings = await opened
    await expect(settings.locator('.settings-nav-item.active')).toBeVisible()
    await setViewport(app, settings, VISUAL_VIEWPORT)
    await settings.bringToFront()
    await settings.screenshot({ path: join(e2eResultsRoot, 'mac-settings.png'), animations: 'disabled', scale: 'css' })
    await expect(settings.locator('.settings-nav-item.active')).toHaveCSS('box-shadow', 'none')
    await clickMenu(session, 'toggle-theme')
    await expect(settings.locator('html')).not.toHaveAttribute('data-theme', theme!)
    await settings.screenshot({ path: join(e2eResultsRoot, 'mac-settings-alt.png'), animations: 'disabled', scale: 'css' })
    await settings.getByTestId('settings-nav-font-sizes').click()
    const row = settings.locator('.fs-row').first()
    const originalSize = await row.locator('.fs-value').innerText()
    await row.getByRole('button', { name: /放大/ }).click()
    await expect(row.locator('.fs-value')).not.toHaveText(originalSize)
    await row.getByRole('button', { name: '恢复默认' }).click()
    await expect(row.locator('.fs-value')).toHaveText(originalSize)
    await clickMenu(session, 'search-settings')
    await expect(settings.getByTestId('settings-nav-filter').locator('input')).toBeFocused()
    expect(await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('new-work')?.enabled)).toBe(false)
    await settings.close()
    await createNovelViaUI(page, '菜单测试')
    const editorOpened = app.waitForEvent('window')
    await page.locator('.novel-card').first().getByRole('button', { name: '打开' }).click()
    const editor = await editorOpened
    await expect(editor.locator('.workspace-shell')).toBeVisible()
    await editor.bringToFront()
    await clickMenu(session, 'command-palette')
    await expect(editor.locator('.command-palette')).toBeVisible()
    expect(await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('save')?.enabled)).toBe(true)
  } finally {
    await closeElectronSession(session)
  }
})

test('Mac 打开设置和查看供应商不访问钥匙串，写入密钥时仍须验证加密能力', async () => {
  test.skip(process.platform !== 'darwin', 'macOS 钥匙串交互')
  const session = await launchElectronSession('mac-keychain', {}, {}, { viewport: VISUAL_VIEWPORT })
  const { app, page } = session
  try {
    // 仅替换本次隔离进程的系统探测，模拟用户未授权，不接触真实钥匙串。
    const probe = await app.evaluateHandle(({ safeStorage }) => {
      const state = { calls: 0 }
      safeStorage.isEncryptionAvailable = () => {
        state.calls++
        return false
      }
      return state
    })
    for (let i = 0; i < 2; i++) {
      const opened = app.waitForEvent('window')
      await page.locator('.app-header').getByRole('button', { name: '设置' }).click()
      const settings = await opened
      await settings.getByTestId('settings-nav-providers').click()
      await expect(settings.locator('.provider-list-empty')).toBeVisible()
      expect(await probe.evaluate(state => state.calls)).toBe(0)
      await settings.close()
    }
    await expect(page.evaluate(() => window.inkmind.settings.providerSave({
      name: 'KeychainTest', apiKey: 'test-value', baseUrl: 'https://example.invalid/v1', api: 'openai-completions',
    }))).rejects.toThrow('系统安全存储不可用')
    expect(await probe.evaluate(state => state.calls)).toBeGreaterThan(0)
    expect(await page.evaluate(() => window.inkmind.settings.providerList())).toEqual([])
  } finally {
    await closeElectronSession(session)
  }
})

test('取消退出后立即恢复菜单，并保留设置草稿', async () => {
  test.skip(process.platform !== 'darwin', 'Mac 原生退出流程')
  const session = await launchElectronSession('mac-cancel', {}, {}, { viewport: VISUAL_VIEWPORT })
  const { app, page } = session
  try {
    const opened = app.waitForEvent('window')
    await page.evaluate(() => window.inkmind.workspace.showSettings())
    const settings = await opened
    await settings.getByTestId('settings-nav-agent-suggestions').click()
    await settings.locator('#agent-suggestions-agent').click()
    await settings.locator('.n-base-select-option').filter({ hasText: '小说正文' }).first().click()
    const draft = settings.locator('.suggestions-panel .action-item textarea').first()
    await expect(draft).toBeVisible()
    const listenerCount = () => app.evaluate(({ ipcMain }) => ipcMain.listenerCount('window:close-cancelled'))
    const before = await listenerCount()
    const original = await draft.inputValue()
    await draft.fill('保留这条尚未保存的草稿')
    await app.evaluate(({ app }) => app.quit())
    const prompt = settings.locator('.n-dialog').filter({ hasText: '有未保存的修改' })
    await prompt.getByRole('button', { name: '取消' }).click({ timeout: 5000 })
    await expect(prompt).toBeHidden()
    await expect(draft).toHaveValue('保留这条尚未保存的草稿')
    try {
      await expect.poll(listenerCount, { timeout: 2000 }).toBe(before)
      await clickMenu(session, 'search-settings')
      await expect(settings.getByTestId('settings-nav-filter').locator('input')).toBeFocused({ timeout: 2000 })
    } finally {
      await draft.fill(original)
      await settings.close()
    }
    const logs = join(session.workspaceRoot, 'logs')
    const files = (await readdir(logs)).filter(name => name.endsWith('.log'))
    expect(files.length).toBeGreaterThan(0)
    for (const name of files) {
      expect((await readFile(join(logs, name), 'utf8')).match(/\[ERROR\]/g)).toBeNull()
    }
  } finally {
    await closeElectronSession(session)
  }
})
