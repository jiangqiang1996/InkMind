import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS, seedOutlineFile } from './helpers/workspace'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

test.describe.configure({ mode: 'serial' })
test.setTimeout(30_000)

test.describe('Electron smoke path', () => {
  let session: ElectronSession
  let workspace: Page

  test.beforeAll(async () => {
    session = await launchElectronSession('smoke')
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('@smoke Electron launches with a secure renderer bridge', async () => {
    const mainState = await session.app.evaluate(async ({ app, BrowserWindow }) => ({
      ready: app.isReady(),
      packaged: app.isPackaged,
      windowCount: BrowserWindow.getAllWindows().length,
      userData: app.getPath('userData'),
    }))
    expect(mainState.ready).toBe(true)
    expect(mainState.packaged).toBe(false)
    expect(mainState.windowCount).toBeGreaterThan(0)
    expect(mainState.userData).toContain('.inkmind')

    const rendererState = await session.page.evaluate(() => {
      const api = window.inkmind
      // 泄漏探测需绕过类型系统：检测 window 上不应存在的 Node 全局（require/ipcRenderer/process）
      return {
        namespaces: ['workspace', 'editor', 'agent', 'status', 'settings'].every(name => Boolean((api as unknown as Record<string, unknown>)[name])),
        hasRequire: Reflect.get(window, 'require') !== undefined,
        hasIpcRenderer: Reflect.get(window, 'ipcRenderer') !== undefined,
        hasProcess: Reflect.get(window, 'process') !== undefined,
      }
    })
    expect(rendererState.namespaces).toBe(true)
    expect(rendererState.hasRequire).toBe(false)
    expect(rendererState.hasIpcRenderer).toBe(false)
    expect(rendererState.hasProcess).toBe(false)
  })

  test('@smoke create a novel, open its workspace, and autosave a file', async () => {
    // 文件级 30s 预算只覆盖桥接与空态断言；本用例含建书收敛 + 工作台首帧门控，
    // 预算须按 helpers/workspace 的建书型作用域口径（NOVEL_SETUP_TIMEOUT_MS）
    test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)
    await expect(session.page.locator('.novel-empty-state')).toBeVisible()
    const name = '冒烟测试小说'
    await createNovelViaUI(session.page, name)
    expect(existsSync(novelDir(session, name))).toBe(true)
    // 新契约：初始目录为空；autosave 用例的目标文档由测试自行落盘（打开工作台前）
    await seedOutlineFile(session, name)
    // 显式 timeout 必须小于测试超时（30s）：窗口未弹出时报错直指窗口事件而非通用 TimeoutError
    const opened = session.app.waitForEvent('window', { timeout: 15_000 }).catch((error: unknown) => {
      throw new Error(`工作台窗口事件未触发: ${error instanceof Error ? error.message : String(error)}`)
    })
    await session.page.locator('.novel-card').filter({ hasText: name }).getByRole('button', { name: '打开' }).click()
    workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible()

    // Sidebar is open by default with section navigation and file tree
    const sidebar = workspace.locator('.workspace-sidebar')
    await expect(sidebar).toBeVisible()

    // Click the "总纲" section button in the sidebar
    await sidebar.locator('.section-btn').filter({ hasText: '总纲' }).click()
    // Click the file node in the tree
    await sidebar.locator('.file-tree-name', { hasText: '00-总纲.md' }).click()

    const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    await expect(editor).toBeVisible()
    await editor.fill('冒烟测试自动保存')
    await expect.poll(() => readFile(join(novelDir(session, name), '总纲', '00-总纲.md'), 'utf-8')).toContain('冒烟测试自动保存')
  })

  test('@smoke native directory selection is deterministic when mocked in main process', async () => {
    // 保存原始实现引用，测试结束时恢复，避免桩泄漏到后续用例
    await session.app.evaluate(({ dialog }, selectedPath) => {
      ;(dialog as unknown as Record<string, unknown>).__originalShowOpenDialog = dialog.showOpenDialog
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedPath] })
    }, session.workspaceRoot)

    try {
      const result = await session.page.evaluate(async () => await window.inkmind.workspace.pickDirectory()) as { path: string | null }
      expect(result.path).toBe(session.workspaceRoot)

      // canceled=true 分支：实现返回 { path: null }
      await session.app.evaluate(({ dialog }) => {
        dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
      })
      const canceledResult = await session.page.evaluate(async () => await window.inkmind.workspace.pickDirectory()) as { path: string | null }
      expect(canceledResult.path).toBeNull()
    } finally {
      // 恢复原始对话框实现
      await session.app.evaluate(({ dialog }) => {
        const d = dialog as unknown as Record<string, unknown>
        const original = d.__originalShowOpenDialog
        if (original) {
          dialog.showOpenDialog = original as typeof dialog.showOpenDialog
          delete d.__originalShowOpenDialog
        }
      })
    }
  })

  test('@smoke editor context actions are disabled in preview mode', async () => {
    const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    await expect(editor).toBeVisible()
    await editor.click({ button: 'right' })
    await expect(workspace.locator('.editor-context-menu')).toBeVisible()

    await workspace.locator('.view-switch').getByRole('button', { name: '预览' }).click()
    const preview = workspace.locator('.markdown-preview')
    await expect(preview).toBeVisible()
    // 先断言视图切换已关闭编辑模式打开的菜单：隔离「切换未关菜单」与「预览区弹出菜单」两种失败
    await expect(workspace.locator('.editor-context-menu')).toBeHidden()
    await preview.click({ button: 'right' })
    await expect(workspace.locator('.editor-context-menu')).toBeHidden()

    await workspace.locator('.view-switch').getByRole('button', { name: '编辑' }).click()
  })
})
