/**
 * 编辑区文件模式 e2e：
 * 目录树文件节点按扩展名挂 TXT/MD/JSON 徽章（其余扩展名无徽章）；编辑区头部横幅已移除，
 * 模式断言以活动标签名（.file-tab.active）与工具栏 Markdown 视图切换为锚（json/txt 无
 * 「编辑/预览」切换、无 Markdown 工具栏）；
 * 角色设计目录里的 Markdown 与目录外 Markdown 同走通用规则（角色档案 JSON 与字段注册表
 * 已退役，角色设计文档就是人的 .md 文件）；图片节点打开只读预览标签。
 * 列表页「导入外部小说」入口弹出转换对话框（默认补全档、无源文件提交中文报错）。
 */
import { test, expect, type Page } from '@playwright/test'
import { writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, importViaHeader, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = '文件模式验证'
const CHARACTER_DIR = '设计/角色设计'
const JSON_REL = '资料库/设定集.json'
const TXT_REL = '正文/第1章.txt'
const MD_REL = `${CHARACTER_DIR}/旧笔记.md`
const CSV_REL = '资料库/对照表.csv'
const PNG_REL = `${CHARACTER_DIR}/示意图.png`
/** 1x1 合法 PNG（仅签名无数据块的伪 PNG 解码失败会走错误态，预览 img 永不挂载） */
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

let session: ElectronSession
let page: Page
let cwd = ''

test.beforeAll(async () => {
  session = await launchElectronSession('editor-file-modes')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(join(cwd, CHARACTER_DIR), { recursive: true })
  await mkdir(join(cwd, '资料库'), { recursive: true })
  await writeFile(join(cwd, TXT_REL), '林潜按住了夺命剑。', 'utf-8')
  await writeFile(join(cwd, MD_REL), '# 旧笔记\n\n**加粗**的设定摘录。\n', 'utf-8')
  await writeFile(join(cwd, JSON_REL), '{\n  "note": "目录外普通 JSON"\n}\n', 'utf-8')
  await writeFile(join(cwd, CSV_REL), 'a,b\n1,2\n', 'utf-8')
  await writeFile(join(cwd, PNG_REL), PNG_BYTES)

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

/** 树导航并打开（分区标签为界面中文短标签：资料=资料库、正文、设计） */
async function openFromTree(relPath: string, sectionLabel: string): Promise<void> {
  await page.locator('.section-btn').filter({ hasText: sectionLabel }).click()
  const parts = relPath.split('/')
  for (let depth = 1; depth < parts.length; depth++) {
    const dirPath = parts.slice(0, depth).join('/')
    const child = page.locator(`.file-tree-node[data-tree-path="${dirPath}/${parts[depth]}"]`)
    if (!(await child.isVisible().catch(() => false))) {
      await page.locator(`.file-tree-node[data-tree-path="${dirPath}"]`).click()
    }
  }
  await page.locator(`.file-tree-node[data-tree-path="${relPath}"]`).click()
}

test('MODE-01: 目录树文件节点按扩展名挂徽章，未归类扩展名无徽章', async () => {
  await page.locator('.section-btn').filter({ hasText: '资料' }).click()
  const jsonNode = page.locator(`.file-tree-node[data-tree-path="${JSON_REL}"]`)
  await expect(jsonNode.locator('.ink-doc-badge--json')).toHaveText('JSON')
  const csvNode = page.locator(`.file-tree-node[data-tree-path="${CSV_REL}"]`)
  await expect(csvNode.locator('.ink-doc-badge')).toHaveCount(0)
  await page.locator('.section-btn').filter({ hasText: '正文' }).click()
  await expect(page.locator(`.file-tree-node[data-tree-path="${TXT_REL}"] .ink-doc-badge--txt`)).toHaveText('TXT')
})

test('MODE-02: 目录外 .json 打开为 JSON 模式——活动标签为 JSON 文件、无视图切换、CodeMirror 挂载', async () => {
  await openFromTree(JSON_REL, '资料')
  await expect(page.locator('.file-tab.active')).toContainText('设定集.json')
  await expect(page.locator('.editor-toolbar-group')).toHaveCount(0)
  await expect(page.locator('.canvas-codemirror .cm-editor')).toBeVisible()
  // json 语言模式挂载：surface 类按编辑模式派生（surface-json）
  await expect(page.locator('.canvas-surface.surface-json')).toBeVisible()
})

test('MODE-03: .txt 打开为 TXT 模式——活动标签为 txt 文件、无视图切换、无 Markdown 工具栏', async () => {
  await openFromTree(TXT_REL, '正文')
  // 头部横幅已移除：以活动标签名锚定打开的文件
  await expect(page.locator('.file-tab.active')).toContainText('第1章.txt')
  await expect(page.locator('.view-switch')).toHaveCount(0)
  await expect(page.locator('.canvas-codemirror .cm-editor')).toBeVisible()
  await expect(page.locator('.editor-toolbar-group')).toHaveCount(0)
  await expect(page.locator('.canvas-surface.surface-txt')).toBeVisible()
})

test('MODE-04: .md 打开为 MD 模式——活动标签为 md 文件、视图切换可用，预览渲染 Markdown', async () => {
  await openFromTree(MD_REL, '设计')
  await expect(page.locator('.file-tab.active')).toContainText('旧笔记.md')
  const viewSwitch = page.locator('.view-switch')
  await expect(page.locator('.editor-toolbar-group').first()).toBeVisible()
  await expect(viewSwitch).toBeVisible()
  // 视图切换在编辑区右上角（工具栏右端，与保存入口同组）：.view-switch 必须是 .editor-toolbar-right 的后代
  await expect(page.locator('.editor-toolbar-right .view-switch')).toBeVisible()
  // 编辑态纯文本契约：basicSetup 默认高亮会把 heading 画成加粗+下划线、strong 画成加粗，
  // 修复后编辑区不得出现任何渲染样式（标记符号原样可见，预览态才渲染）
  const headingStyle = await page.locator('.cm-line').first().evaluate(el => {
    const style = getComputedStyle(el)
    return { weight: style.fontWeight, decoration: style.textDecorationLine }
  })
  expect(headingStyle.weight).toBe('400')
  expect(headingStyle.decoration).toBe('none')
  await viewSwitch.getByRole('button', { name: '预览' }).click()
  const preview = page.locator('.markdown-preview')
  await expect(preview).toBeVisible()
  await expect(preview.locator('h1')).toHaveText('旧笔记')
  await expect(preview.locator('strong')).toHaveText('加粗')
  await viewSwitch.getByRole('button', { name: '编辑' }).click()
  await expect(page.locator('.canvas-codemirror .cm-editor')).toBeVisible()
  await expect(page.locator('.canvas-surface.surface-markdown')).toBeVisible()
})

test('MODE-05: 图片节点打开只读预览标签', async () => {
  await openFromTree(PNG_REL, '设计')
  await expect(page.locator('.image-canvas .image-preview img')).toBeVisible()
  await expect(page.locator('.canvas-codemirror')).toHaveCount(0)
})

test('MODE-07: 预览态右键保留原生菜单；查找面板置顶且只查找不替换', async () => {
  await openFromTree(MD_REL, '设计')
  await page.locator('.view-switch').getByRole('button', { name: '预览' }).click()
  const preview = page.locator('.markdown-preview')
  await expect(preview).toBeVisible()
  // 只读文档面不得吞掉原生右键菜单（否则选中文字后无法用鼠标复制）
  const defaultPrevented = await preview.evaluate(el => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    el.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(defaultPrevented).toBe(false)

  // 预览态 Ctrl+F 打开只读查找面板：有查找/计数/导航，没有替换行；面板位于预览顶部
  await page.locator('.workspace-center').click()
  await page.keyboard.press('Control+f')
  const previewPanel = page.locator('.preview-search-panel')
  await expect(previewPanel).toBeVisible({ timeout: 5_000 })
  await expect(previewPanel.locator('.isp-replace-row')).toHaveCount(0)
  await expect(previewPanel.locator('.isp-input').first()).toBeFocused()
  const panelBox = await previewPanel.boundingBox()
  const previewBox = await preview.boundingBox()
  expect(panelBox).not.toBeNull()
  expect(previewBox).not.toBeNull()
  expect(panelBox!.y - previewBox!.y).toBeLessThan(120)
  await previewPanel.locator('.isp-input').first().fill('加粗')
  await expect(previewPanel.locator('.isp-count')).toHaveText('1/1')
  await previewPanel.locator('.isp-input').first().press('Escape')
  await expect(previewPanel).toBeHidden()

  // 预览态 Ctrl+R 同样降级为只读查找：不出现替换入口
  await page.keyboard.press('Control+r')
  await expect(previewPanel).toBeVisible()
  await expect(previewPanel.locator('.isp-replace-row')).toHaveCount(0)
  await previewPanel.locator('.isp-input').first().press('Escape')

  // 编辑面查找面板同样置顶（CM6 top panel 容器）
  await page.locator('.view-switch').getByRole('button', { name: '编辑' }).click()
  await page.locator('.workspace-center').click()
  await page.keyboard.press('Control+f')
  const editorPanel = page.locator('.cm-panels-top .ink-search-panel')
  await expect(editorPanel).toBeVisible({ timeout: 5_000 })
  await editorPanel.locator('.isp-input').first().press('Escape')
})

test('MODE-08: 标签栏方向键漫游；焦点在关闭钮上同样可导航', async () => {
  await page.locator('.file-tab.active').focus()
  await page.keyboard.press('ArrowLeft')
  await expect(page.locator('.file-tab.active')).toContainText('第1章.txt')
  await expect(page.locator('.file-tab.active')).toBeFocused()
  // 关闭钮是 role=tab 的兄弟节点：方向键必须以槽位反查所属标签，不能按 contains 判定
  await page.locator('.file-tab-slot.active .file-tab-close').focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.file-tab.active')).toContainText('旧笔记.md')
  await expect(page.locator('.file-tab.active')).toBeFocused()
})

test('MODE-09: 插入表格选择器支持方向键选择行列', async () => {
  await openFromTree(MD_REL, '设计')
  // 窄中栏会把块级/插入组折叠进「更多格式」：按容器宽度选择可见入口
  const direct = page.locator('.editor-toolbar button[aria-label="表格"]')
  if (await direct.isVisible().catch(() => false)) {
    await direct.click()
  } else {
    await page.locator('.editor-toolbar button[aria-label="更多格式"]').click()
    await page.locator('.n-dropdown-option').filter({ hasText: '表格' }).first().click()
  }
  const modal = page.locator('[role="dialog"]').filter({ hasText: '插入表格' }).first()
  await expect(modal).toBeVisible()
  const cells = modal.locator('.table-picker-cell')
  await cells.first().focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowRight')
  await expect(modal.locator('.table-picker-value')).toHaveText('3 × 2')
  await page.keyboard.press('Enter')
  await expect(modal).toBeHidden({ timeout: 5_000 })
  await expect.poll(async () => (await page.locator('.cm-content').innerText()).includes('|')).toBe(true)
})

test('MODE-06: 列表页导入外部小说入口——弹窗只有选稿入口（档位单选已随归档流水线退役）、无源文件提交中文报错', async () => {
  await session.page.bringToFront()
  await importViaHeader(session.page, 'external')
  // 导入表单为列表页头部按钮唤起的弹窗（确定后主进程建书置备并在后台无人值守跑流水线）
  const dialog = session.page.locator('[data-testid="import-dialog"]')
  await expect(dialog).toBeVisible()
  // 选稿 = 文件 / 目录两个原生对话框入口；忠实度三档单选已随归档流水线退役，弹窗不再有档位控件
  await expect(dialog.locator('[data-testid="import-dialog-pick-files-btn"]')).toBeVisible()
  await expect(dialog.locator('[data-testid="import-dialog-pick-dirs-btn"]')).toBeVisible()
  await expect(dialog.locator('input[type="radio"]')).toHaveCount(0)
  await expect(dialog.locator('[data-testid="import-dialog-source-list"]')).toHaveCount(0)
  await dialog.locator('[data-testid="import-dialog-submit-btn"]').click()
  await expect(dialog.locator('.import-dialog-error')).toContainText('原稿')
  await dialog.locator('[data-testid="import-dialog-cancel-btn"]').click()
  await expect(dialog).toBeHidden()
})
