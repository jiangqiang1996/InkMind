import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(20_000)

let session: ElectronSession
let workspace: Page
const novelName = '工作台功能小说'

async function openWorkspace(name = novelName) {
  const card = session.page.locator('.novel-card').filter({ hasText: name })
  if (!(await card.isVisible().catch(() => false))) {
    // 建书收敛走仓库单一真源预算（helpers/workspace 的 NOVEL_CREATE_TIMEOUT_MS）：
    // 本地固定 10s 等待在整机负载（37 分钟串行套件尾部）下会先于收敛窗口假红
    await createNovelViaUI(session.page, name)
  }
  let windowWaitError: unknown = null
  // 显式 timeout 必须小于测试超时（20s）：否则 waitForEvent 默认 30s 挂起到测试超时，
  // catch 与 findWorkspaceWindow 兜底永不可达，只留下通用 TimeoutError
  const opened = session.app.waitForEvent('window', { timeout: 5_000 }).catch((error: unknown) => { windowWaitError = error; return null })
  await card.getByRole('button', { name: '打开' }).click()
  const candidate = await opened
  // 验证捕获窗口确为工作台（防止更新提示等非工作台窗口混入，与 rewrite-entry.spec.ts 对齐）：
  // 限时等待 shell 渲染（保留原 10s 容差）；未通过则回退 findWorkspaceWindow 轮询兜底
  if (candidate && await candidate.locator('.workspace-shell').waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false)) {
    workspace = candidate
  } else {
    workspace = await findWorkspaceWindow(windowWaitError)
  }
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 10_000 })
}

async function findWorkspaceWindow(windowWaitError: unknown = null): Promise<Page> {
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const candidate of session.app.windows()) {
      // 工作区根元素为 .workspace-shell（EditorLayout.vue），渲染层不存在 .editor-layout
      if (await candidate.locator('.workspace-shell').isVisible().catch(() => false)) return candidate
    }
    await session.page.waitForTimeout(100)
  }
  const reason = windowWaitError instanceof Error ? `（waitForEvent 失败：${windowWaitError.message}）` : ''
  throw new Error(`未找到小说工作台窗口${reason}`)
}

async function createInDirectory(directory: string, name: string) {
  await workspace.mouse.click(1, 1)
  await expect(workspace.locator('.tree-context-menu')).toBeHidden()
  const node = workspace.locator('.file-tree-node.is-directory').filter({ hasText: directory }).first()
  await node.click({ button: 'right' })
  await expect(workspace.locator('.tree-context-menu')).toBeVisible()
  await workspace.locator('.tree-context-menu').getByRole('menuitem', { name: '新建文件' }).click()
  const dialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: '文件名' }).fill(name)
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(dialog).toBeHidden()
}

test.beforeAll(async () => { session = await launchElectronSession('workspace-features') })
test.afterAll(async () => { await closeElectronSession(session) })

test('R1/R2: real top-level tree nodes are navigable and renamable/deletable', async () => {
  // 本用例承担建书（createNovelViaUI）：预算取建书型用例基线，避免收敛窗口大于用例预算被杀
  test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)
  await openWorkspace()
  const names = await workspace.locator('.tree-content > .file-tree-node-wrapper > .file-tree-node .file-tree-name').allTextContents()
  // 新契约：真实全量树，顶层 = 磁盘全部条目（.inkmind 除外）：初始目录 + AGENTS.md；目录优先、文件靠后
  expect([...names].sort()).toEqual(['设计', '总纲', '卷纲', '章纲', '正文', '资料库', 'AGENTS.md'].sort())
  expect(names[names.length - 1]).toBe('AGENTS.md')
  const root = workspace.locator('.file-tree-node').filter({ has: workspace.locator('.file-tree-name', { hasText: '正文' }) }).first()
  await root.click({ button: 'right' })
  await expect(workspace.locator('.tree-context-menu')).toContainText('新建文件')
  // IDEA 式自由树：顶层真实目录可重命名/删除（菜单入口可见）
  await expect(workspace.locator('.tree-context-menu').getByRole('menuitem', { name: '重命名' })).toHaveCount(1)
  await expect(workspace.locator('.tree-context-menu').getByRole('menuitem', { name: '删除' })).toHaveCount(1)
})

test('R1: catalog subdirectory is deletable and renamable via UI; delete self-heals on write', async () => {
  // 新契约（IDEA 式自由树）：受控子目录与普通目录同权——重命名/删除入口均可见，
  // 主进程不再拒绝受控目录改名；删除后写入路径 mkdir recursive 自愈
  // 受控子目录为惰性创建：先经 IPC 建出 设计/世界观，fs watcher 推送 tree-changed 后树自动刷新
  await workspace.evaluate(() =>
    window.inkmind.editor.createEntry({ parentPath: '设计', name: '世界观', type: 'directory' })
  )
  await workspace.locator('.file-tree-node.is-directory[data-tree-path="设计"]').click()
  const node = workspace.locator('.file-tree-node.is-directory[data-tree-path="设计/世界观"]')
  await expect(node).toBeVisible({ timeout: 10_000 })
  await node.click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '重命名' })).toHaveCount(1)
  await expect(menu.getByRole('menuitem', { name: '删除' })).toHaveCount(1)
  // UI 全流程删除：确认对话框 → 磁盘目录消失 → 树节点移除
  await menu.getByRole('menuitem', { name: '删除' }).click()
  const dialog = workspace.locator('.n-dialog').filter({ hasText: '确认删除' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '删除' }).click()
  await expect.poll(() => existsSync(join(novelDir(session, novelName), '设计', '世界观'))).toBe(false)
  await expect(node).toHaveCount(0, { timeout: 10_000 })
  // 自愈：向已删除的受控目录写入文件自动补建父目录（writeFile mkdir recursive 口径）
  await workspace.evaluate(() =>
    window.inkmind.editor.writeFile({ filePath: '设计/世界观/地理/山脉.md', content: '# 山脉\n' })
  )
  await expect.poll(() => existsSync(join(novelDir(session, novelName), '设计', '世界观', '地理', '山脉.md'))).toBe(true)
})

test('R2/R6: context-menu creation lands file names verbatim (no extension coercion)', async () => {
  // 新契约：正文下创建文件不再强制 .txt、其他目录不再强制 .md，名字原样落盘
  await createInDirectory('正文', '第一章.txt')
  await createInDirectory('总纲', '补充设定.md')
  await expect.poll(() => existsSync(join(novelDir(session, novelName), '正文', '第一章.txt'))).toBe(true)
  await expect.poll(() => existsSync(join(novelDir(session, novelName), '总纲', '补充设定.md'))).toBe(true)
})

test('R3/R9: file selection opens a tab and manual edits autosave', async () => {
  // serial 语义：前序 R2/R6 失败时本用例被 Playwright 直接跳过，成功时文件必然已落盘
  //（R2/R6 已轮询确认），故无需自行创建文件的兜底分支，显式断言前置即可
  const targetFile = join(novelDir(session, novelName), '总纲', '补充设定.md')
  expect(existsSync(targetFile), '前置失败：R2/R6 应已创建 总纲/补充设定.md').toBe(true)
  await workspace.locator('.section-btn').filter({ hasText: '总纲' }).click()
  await workspace.locator('.file-tree-name', { hasText: '补充设定.md' }).click()
  // 断言对应文件的标签页已打开，不假定此前无残留标签页
  await expect(workspace.locator('.file-tab').filter({ hasText: '补充设定.md' })).toBeVisible()
  const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
  await expect(editor).toBeVisible()
  await editor.fill('工作台自动保存内容')
  await expect.poll(async () => readFile(targetFile, 'utf-8')).toContain('工作台自动保存内容')
})

test('R7: selected tree content exposes floating assist', async () => {
  const file = workspace.getByRole('tree', { name: '文件树' }).getByText('补充设定.md', { exact: true })
  await file.click()
  await expect(workspace.locator('.ai-assist-button')).toBeVisible()
  await workspace.locator('.ai-assist-button').click()
  await expect(workspace.locator('.floating-assistant')).toBeVisible()
  await workspace.locator('.floating-assistant').getByRole('button', { name: '关闭' }).click()
  await expect(workspace.locator('.floating-assistant')).toBeHidden()
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
})

test('R7 and chat R1/R3: AI panel exposes scope controls', async () => {
  if (workspace.isClosed()) await openWorkspace()
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  const scopeFile = '范围设定.md'
  await createInDirectory('总纲', scopeFile)
  const scopeFileName = scopeFile
  // 状态隔离：面板可能已被前序步骤打开
  if (await workspace.locator('.workspace-panel.open').count()) await workspace.keyboard.press('Control+j')
  await workspace.getByRole('button', { name: 'AI 助手' }).click()
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible()
  await expect(workspace.getByRole('button', { name: '添加工作空间文件' })).toBeVisible()
  await expect(workspace.locator('.ink-scope-action[aria-label="添加外部文件"]')).toBeVisible()
  await workspace.getByRole('button', { name: '添加工作空间文件' }).click()
  const scopeDialog = workspace.locator('.n-modal').filter({ hasText: '选择工作空间文件' })
  await expect(scopeDialog).toBeVisible()
  const scopeNode = scopeDialog.locator('.n-tree-node').filter({ hasText: scopeFileName }).first()
  await expect(scopeNode).toBeVisible()
  const scopeCheckbox = scopeNode.locator('.n-checkbox')
  await scopeCheckbox.click()
  await expect(scopeCheckbox).toHaveClass(/n-checkbox--checked/, { timeout: 3000 })
  await scopeDialog.getByRole('button', { name: '确认选择' }).click()
  await expect(scopeDialog).toBeHidden()
  await expect(workspace.locator('.chat-composer-scope')).toContainText(scopeFileName)
})

test('R7 and chat R1/R3: explicit attach-current-file mounts the active editable file', async () => {
  if (workspace.isClosed()) await openWorkspace()
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  const panel = workspace.locator('.workspace-panel.open')
  await expect(panel).toBeVisible()
  // 切到前序用例打开的 总纲/补充设定.md 标签（上一用例新建的 范围设定.md 已挂载，
  // 当前按钮随之禁用是「已挂载」的正确表现）；右栏不自动感知打开文件，需显式点「引用当前文件」
  await workspace.locator('.file-tab').filter({ hasText: '补充设定.md' }).click()
  const attach = workspace.getByTestId('attach-current-file-btn')
  await expect(attach).toBeVisible()
  await expect(attach).toBeEnabled()
  await attach.click()
  await expect(panel.locator('.chat-composer-scope')).toContainText('补充设定.md')
  // 已挂载后按钮禁用，避免重复加入同一文件
  await expect(attach).toBeDisabled()
})
