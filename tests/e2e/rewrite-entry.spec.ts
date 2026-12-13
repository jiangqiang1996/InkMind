import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'

// 文章重写入口契约：仅正文文件的右键菜单（文件树 + 编辑器）显示，其他文件隐藏
test.describe.configure({ mode: 'serial' })
test.setTimeout(30_000)

let session: ElectronSession
let workspace: Page
const novelName = '重写入口验证小说'

async function findWorkspaceWindow(): Promise<Page> {
  for (let attempt = 0; attempt < 100; attempt++) {
    for (const candidate of session.app.windows()) {
      if (await candidate.locator('.workspace-shell').isVisible().catch(() => false)) return candidate
    }
    await session.page.waitForTimeout(100)
  }
  throw new Error('未找到小说工作台窗口')
}

async function openWorkspace() {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  if (!(await card.isVisible().catch(() => false))) {
    await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
    await dialog.getByRole('button', { name: '创建' }).click()
    await expect(card).toBeVisible()
  }
  // 显式 timeout 必须小于测试超时（30s）：否则 waitForEvent 默认 30s 挂起到测试超时，
  // catch 与 findWorkspaceWindow 兜底永不可达
  const opened = session.app.waitForEvent('window', { timeout: 5_000 }).catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  const candidate = await opened
  // 验证新窗口确实是工作台（防止捕获更新提示/对话框等非工作台窗口）
  if (candidate && await candidate.locator('.workspace-shell').isVisible().catch(() => false)) {
    workspace = candidate
  } else {
    workspace = await findWorkspaceWindow()
  }
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 10_000 })
}

async function dismissMenus() {
  // Escape 关闭文件树右键菜单；再点击顶栏面包屑区域关闭编辑器右键菜单
  await workspace.keyboard.press('Escape')
  await workspace.locator('.topbar-breadcrumb').click()
  await expect(workspace.locator('.tree-context-menu')).toBeHidden()
  await expect(workspace.locator('.editor-context-menu')).toBeHidden()
}

test.beforeAll(async () => {
  session = await launchElectronSession('rewrite-entry')
  await openWorkspace()
  // 正文目录下新建章节文件（新契约：名字原样落盘，扩展名由用户自定）
  const bodyDir = workspace.locator('.file-tree-node.is-directory').filter({ hasText: '正文' }).first()
  await bodyDir.click({ button: 'right' })
  await workspace.locator('.tree-context-menu').getByRole('menuitem', { name: '新建文件' }).click()
  const createDialog = workspace.getByRole('dialog', { name: '新建文件' })
  await createDialog.getByRole('textbox', { name: '文件名' }).fill('第一章.txt')
  await createDialog.getByRole('button', { name: '创建' }).click()
  await expect(createDialog).toBeHidden()
  // 新建后展开正文目录，确保章节节点可见
  await bodyDir.click()
  const bodyFileNode = workspace.locator('.file-tree-node').filter({ hasText: '第一章' }).first()
  await expect(bodyFileNode).toBeVisible()
})

test.afterAll(async () => {
  // beforeAll 若在 launchElectronSession 阶段失败，session 为 undefined，跳过关闭避免二次抛错
  if (session) await closeElectronSession(session)
})

test('文件树右键：正文文件显示文章重写入口并可打开设置', async () => {
  await dismissMenus()
  const bodyFile = workspace.locator('.file-tree-node').filter({ hasText: '第一章' }).first()
  await bodyFile.click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  const entry = menu.getByRole('menuitem', { name: '文章重写…' })
  await expect(entry).toBeVisible()
  await entry.click()
  const dialog = workspace.getByRole('dialog', { name: '文章重写设置' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
})

test('文件树右键：非正文文件隐藏文章重写入口', async () => {
  await dismissMenus()
  const agentsFile = workspace.locator('.file-tree-node').filter({ hasText: 'AGENTS.md' }).first()
  await agentsFile.click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '文章重写…' })).toHaveCount(0)
})

test('编辑器右键：正文文件显示文章重写入口', async () => {
  await dismissMenus()
  // 打开正文文件标签
  await workspace.locator('.file-tree-node').filter({ hasText: '第一章' }).first().click()
  // 断言活动编辑器确实是正文文件（路径横幅已移除，以活动标签名锚定）
  await expect(workspace.locator('.file-tab.active')).toContainText('第一章.txt', { timeout: 5_000 })
  await workspace.locator('.canvas-codemirror .cm-content').click({ button: 'right' })
  const menu = workspace.locator('.editor-context-menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '文章重写…' })).toBeVisible()
})

test('编辑器右键：非正文文件隐藏文章重写入口', async () => {
  await dismissMenus()
  await workspace.locator('.file-tree-node').filter({ hasText: 'AGENTS.md' }).first().click()
  // 断言活动编辑器确实切换到了 AGENTS.md（防止残留正文编辑器的 DOM 导致假绿；以活动标签名锚定）
  await expect(workspace.locator('.file-tab.active')).toContainText('AGENTS.md', { timeout: 5_000 })
  await workspace.locator('.canvas-codemirror .cm-content').click({ button: 'right' })
  const menu = workspace.locator('.editor-context-menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '文章重写…' })).toHaveCount(0)
})
