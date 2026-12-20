/**
 * IDEA 式自由目录树的细粒度契约 e2e（tree-clipboard.spec.ts 的补充面）：
 * - N1 新建对话框自由命名：无扩展名/任意扩展名原样落盘，Enter 键提交
 * - N2 重命名原样落盘（扩展名随用户输入改变），已打开标签迁移到新路径
 * - N3 树内键盘剪贴板：Ctrl+C/Ctrl+V 复制、Ctrl+X/Ctrl+V 移动、粘贴后剪贴板清空
 * - N4 F2 打开重命名对话框（预填当前名，Esc 取消不落盘）、Delete 打开删除确认（取消保留文件）
 * - N5 粘贴到文件节点 = 落入其父目录（IDEA 语义）
 * - N6 快捷导航只列磁盘真实存在的顶层目录：删除卷纲后按钮消失，重建后恢复
 * - N7 小说列表卡片展示「创建/上次打开」且无篇幅分类文案
 * - N9 各目录格式推荐分档（正文只 .txt / 大纲域三项 / 手写后缀按手写格式落盘）
 * - D1 新建目录预设快捷方式隐藏已存在目录；手动同名输入行内校验且提交禁用
 * - D2 全部顶层目录/文件可删除；删空后树与快捷导航收敛为空且预设全开，可手动重建
 *
 * 键盘用例以 untrusted keydown 派发到树节点（冒泡至 document 全局监听，真实按键同路径）：
 * 无头/后台窗口的 OS 前台状态会使 DOM 焦点失效，真实 keyboard.press 无法稳定表达「焦点在树内」。
 */
import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir as resolveNovelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(20_000)

/** D 系列是破坏性用例（逐条删除顶层条目后重建，每条删除都走一遍菜单 + 确认对话框）：
 *  文件级 20s 只覆盖 N 系列的单步树契约断言，这里按删除轮数给足预算。 */
const DESTRUCTIVE_TEST_TIMEOUT_MS = 180_000

let session: ElectronSession
let workspace: Page
const novelName = '树契约细粒度验证'
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

const novelDir = () => resolveNovelDir(session, novelName)

async function openWorkspace() {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  // 首帧门控：工作台窗口 show 前不渲染 .workspace-shell，须限时等待而非瞬时判定
  const opened = session.app.waitForEvent('window', { timeout: 5_000 }).catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  const candidate = await opened
  if (candidate && await candidate.locator('.workspace-shell').waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false)) {
    workspace = candidate
    return
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const win of session.app.windows()) {
      if (await win.locator('.workspace-shell').isVisible().catch(() => false)) {
        workspace = win
        return
      }
    }
    await session.page.waitForTimeout(100)
  }
  throw new Error('未找到小说工作台窗口')
}

async function openMenuOn(path: string) {
  await workspace.mouse.click(1, 1)
  await expect(workspace.locator('.tree-context-menu')).toBeHidden()
  await workspace.locator(`.file-tree-node[data-tree-path="${path}"]`).click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  return menu
}

/** 在树节点上派发 keydown（bubbles 至 document 全局监听）：模拟焦点在树内的键盘操作 */
async function pressOnNode(path: string, key: string, ctrl = false) {
  await workspace.locator(`.file-tree-node[data-tree-path="${path}"]`).evaluate(
    (element, payload) => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key: payload.key, ctrlKey: payload.ctrl, bubbles: true, cancelable: true }))
    },
    { key, ctrl },
  )
}

test.beforeAll(async () => {
  // 文件级 20s 预算只覆盖单条树契约断言；本钩子含建书收敛 + 夹具落盘 + 工作台首帧门控，
  // 预算须按 helpers/workspace 的建书型作用域口径（NOVEL_SETUP_TIMEOUT_MS）
  test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)
  session = await launchElectronSession('tree-contract')
  await createNovelViaUI(session.page, novelName)
  await mkdir(join(novelDir(), '正文'), { recursive: true })
  await writeFile(join(novelDir(), '正文', '源章.txt'), '键盘剪贴板源内容。', 'utf-8')
  await writeFile(join(novelDir(), '正文', '移动章.txt'), '重命名与移动夹具。', 'utf-8')
  await writeFile(join(novelDir(), '正文', '插图.png'), PNG_BYTES)
  await openWorkspace()
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
})
test.afterAll(async () => { await closeElectronSession(session) })

test('N1: 新建对话框命名与推荐后缀（根级不输后缀补 .md，任意后缀原样），Enter 键提交', async () => {
  // 根级（合成根菜单）创建无后缀名文件：根目录同样推荐 .md，不输后缀自动补
  const box = await workspace.locator('.sidebar-tree').boundingBox()
  expect(box).not.toBeNull()
  await workspace.mouse.click(box!.x + box!.width / 2, box!.y + box!.height - 24, { button: 'right' })
  await workspace.locator('.tree-context-menu').getByRole('menuitem', { name: '新建文件' }).click()
  let dialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: '文件名' }).fill('无扩展名笔记')
  await dialog.getByRole('textbox', { name: '文件名' }).press('Enter')
  await expect(dialog).toBeHidden({ timeout: 5_000 })
  await expect.poll(() => existsSync(join(novelDir(), '无扩展名笔记.md')), { timeout: 10_000 }).toBe(true)

  // 子目录内创建任意扩展名文件（json 属文本白名单，树中可见）：名字已带后缀 → 不追加
  const menu = await openMenuOn('资料库')
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  dialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: '文件名' }).fill('设定.json')
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(() => existsSync(join(novelDir(), '资料库', '设定.json')), { timeout: 10_000 }).toBe(true)
  // 折叠目录的子节点不进 DOM：经分区导航展开资料库后再断言树节点
  await workspace.locator('.section-btn').filter({ hasText: '资料' }).click()
  await expect(workspace.locator('.file-tree-node[data-tree-path="资料库/设定.json"]')).toBeVisible({ timeout: 10_000 })
})

test('N2: 重命名原样落盘且已打开标签迁移到新路径', async () => {
  await workspace.locator('.file-tree-node[data-tree-path="正文/移动章.txt"]').click()
  await expect(workspace.locator('.file-tab').filter({ hasText: '移动章.txt' })).toBeVisible()
  const menu = await openMenuOn('正文/移动章.txt')
  await menu.getByRole('menuitem', { name: '重命名' }).click()
  const renameDialog = workspace.locator('[role="dialog"]').filter({ hasText: '重命名' })
  await expect(renameDialog).toBeVisible()
  await expect(renameDialog.locator('input')).toHaveValue('移动章.txt')
  // 扩展名随用户输入改变（不再按目录收敛）
  await renameDialog.locator('input').fill('移动章v2.markdown')
  await renameDialog.getByRole('button', { name: '确认' }).click()
  await expect(renameDialog).toBeHidden({ timeout: 5_000 })
  await expect.poll(() => existsSync(join(novelDir(), '正文', '移动章v2.markdown')), { timeout: 10_000 }).toBe(true)
  expect(existsSync(join(novelDir(), '正文', '移动章.txt'))).toBe(false)
  // 标签迁移：旧路径标签消失、新路径标签接管同一缓冲
  await expect(workspace.locator('.file-tab').filter({ hasText: '移动章v2.markdown' })).toBeVisible({ timeout: 10_000 })
  await expect(workspace.locator('.file-tab').filter({ hasText: '移动章.txt' })).toHaveCount(0)
})

test('N2b: 模态对话框打开时宿主快捷键不分发（Ctrl+W 不得关闭背后标签）', async () => {
  await workspace.locator('.file-tree-node[data-tree-path="正文/移动章v2.markdown"]').click()
  await expect(workspace.locator('.file-tab.active')).toContainText('移动章v2.markdown')
  const tabCount = await workspace.locator('.file-tab').count()
  const menu = await openMenuOn('正文')
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  const dialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  const input = dialog.getByRole('textbox', { name: '文件名' })
  await input.fill('模态期间不应关标签')
  await input.press('Control+w')
  await expect(dialog).toBeVisible()
  expect(await workspace.locator('.file-tab').count(), '模态期间 Ctrl+W 不得关闭背后标签').toBe(tabCount)
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
})

test('N3: 树内键盘剪贴板复制/移动/清空', async () => {
  await pressOnNode('正文/源章.txt', 'c', true)
  await pressOnNode('资料库', 'v', true)
  await expect.poll(() => existsSync(join(novelDir(), '资料库', '源章.txt')), { timeout: 10_000 }).toBe(true)
  expect(existsSync(join(novelDir(), '正文', '源章.txt'))).toBe(true)
  // 剪切-粘贴为移动
  await pressOnNode('正文/源章.txt', 'x', true)
  await pressOnNode('总纲', 'v', true)
  await expect.poll(() => existsSync(join(novelDir(), '总纲', '源章.txt')), { timeout: 10_000 }).toBe(true)
  await expect.poll(() => existsSync(join(novelDir(), '正文', '源章.txt')), { timeout: 10_000 }).toBe(false)
  // 剪贴板已清空：再次粘贴不产生新副本
  await pressOnNode('总纲', 'v', true)
  await workspace.waitForTimeout(500)
  expect(existsSync(join(novelDir(), '总纲', '源章 - 副本.txt'))).toBe(false)
})

test('N4: F2 重命名预填与 Esc 取消、Delete 删除确认与取消保留', async () => {
  await pressOnNode('资料库/设定.json', 'F2')
  const renameDialog = workspace.locator('[role="dialog"]').filter({ hasText: '重命名' })
  await expect(renameDialog).toBeVisible()
  await expect(renameDialog.locator('input')).toHaveValue('设定.json')
  await workspace.keyboard.press('Escape')
  await expect(renameDialog).toBeHidden({ timeout: 5_000 })
  expect(existsSync(join(novelDir(), '资料库', '设定.json'))).toBe(true)

  await pressOnNode('资料库/设定.json', 'Delete')
  const deleteDialog = workspace.locator('.n-dialog').filter({ hasText: '确认删除' })
  await expect(deleteDialog).toBeVisible()
  await deleteDialog.getByRole('button', { name: '取消' }).click()
  await expect(deleteDialog).toBeHidden({ timeout: 5_000 })
  expect(existsSync(join(novelDir(), '资料库', '设定.json'))).toBe(true)
})

test('N5: 粘贴到文件节点落入其父目录', async () => {
  // N3 的剪切目标目录处于折叠态：经分区导航展开总纲后子节点才进 DOM
  await workspace.locator('.section-btn').filter({ hasText: '总纲' }).click()
  const menu = await openMenuOn('总纲/源章.txt')
  await menu.getByRole('menuitem', { name: '复制', exact: true }).click()
  const targetMenu = await openMenuOn('正文/插图.png')
  await targetMenu.getByRole('menuitem', { name: '粘贴' }).click()
  // 插图.png 的父目录为正文：副本落在正文而非 png 之下
  await expect.poll(() => existsSync(join(novelDir(), '正文', '源章.txt')), { timeout: 10_000 }).toBe(true)
})

test('N6: 快捷导航只列磁盘存在的顶层目录', async () => {
  await expect(workspace.locator('.section-btn').filter({ hasText: '卷纲' })).toHaveCount(1)
  const menu = await openMenuOn('卷纲')
  await menu.getByRole('menuitem', { name: '删除' }).click()
  const deleteDialog = workspace.locator('.n-dialog').filter({ hasText: '确认删除' })
  await expect(deleteDialog).toBeVisible()
  await deleteDialog.getByRole('button', { name: '删除' }).click()
  await expect.poll(() => existsSync(join(novelDir(), '卷纲')), { timeout: 10_000 }).toBe(false)
  await expect(workspace.locator('.section-btn').filter({ hasText: '卷纲' })).toHaveCount(0)
  // 根菜单重建后按钮恢复：合成根菜单经容器派发打开（不依赖空白区坐标）
  const rootMenu = await openRootMenu()
  await rootMenu.getByRole('menuitem', { name: '新建目录' }).click()
  const dialog = workspace.getByRole('dialog', { name: '新建目录' })
  await expect(dialog).toBeVisible()
  await dialog.getByPlaceholder('输入自定义目录名（可选）').fill('卷纲')
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(dialog).toBeHidden()
  await expect(workspace.locator('.section-btn').filter({ hasText: '卷纲' })).toHaveCount(1, { timeout: 10_000 })
})

test('N7: 列表卡片展示创建/上次打开且无篇幅分类文案', async () => {
  // 列表页数据在开窗前加载：重载一次读取 touchNovelOpened 落盘的上次打开时间
  await session.page.reload()
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  await expect(card).toBeVisible()
  await expect(card.getByText('创建:', { exact: false })).toBeVisible()
  await expect(card.getByText('上次打开:', { exact: false })).toBeVisible()
  await expect(card.getByText('更新:', { exact: false })).toHaveCount(0)
  // 篇幅不是软件维度：卡片除书名/作者名/章正文计数/日期四类文字外无任何分类标签，「篇」字即违规
  expect(await card.textContent() || '').not.toContain('篇')
})

/** 打开合成根菜单：直接向 .sidebar-tree 元素派发 contextmenu（handler 挂在容器自身），
 *  不依赖空白区坐标——树滚动/展开态下坐标会落在节点或底栏上 */
async function openRootMenu() {
  await workspace.mouse.click(1, 1)
  await expect(workspace.locator('.tree-context-menu')).toBeHidden()
  await workspace.locator('.sidebar-tree').evaluate(el => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 240, clientY: 420 }))
  })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  return menu
}
async function deleteTopEntry(name: string) {
  // 对话框离场遮罩会吞掉后续点击（离场过渡走 rAF，后台窗/重负载下滞留更久），故先等遮罩
  // 完全退场再验树；删除点击若被遮罩吞掉则重开一轮（有界），树节点消失才是删除生效的证据
  for (let round = 0; round < 2; round++) {
    const menu = await openMenuOn(name)
    await menu.getByRole('menuitem', { name: '删除' }).click()
    const dialog = workspace.locator('.n-dialog').filter({ hasText: '确认删除' })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: '删除' }).click()
    await expect(dialog).toBeHidden({ timeout: 15_000 })
    if (await workspace.locator(`.file-tree-node[data-tree-path="${name}"]`).isHidden().catch(() => false)) return
  }
  await expect(workspace.locator(`.file-tree-node[data-tree-path="${name}"]`)).toBeHidden({ timeout: 10_000 })
}

test('N9: 各目录格式推荐分档 + 手写后缀按手写格式落盘', async () => {
  // 正文：只推荐 .txt 一项（章节正文只走这一种）
  let menu = await openMenuOn('正文')
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  let dialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.format-choice-chip')).toHaveCount(1)
  await expect(dialog.locator('.format-choice-chip').first()).toContainText('.txt')
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()

  // 大纲域：Markdown / 思维导图 / 时间轴 三项
  menu = await openMenuOn('总纲')
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  dialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.format-choice-chip')).toHaveCount(3)
  await expect(dialog.locator('.format-choice-chip').nth(0)).toContainText('.md')
  await expect(dialog.locator('.format-choice-chip').nth(1)).toContainText('.mind')
  await expect(dialog.locator('.format-choice-chip').nth(2)).toContainText('.tl')
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()

  // 手写后缀：正文里写 .tl → 按手写格式创建（落盘内容是可解析的时间轴 JSON，不是空壳）
  menu = await openMenuOn('正文')
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  dialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: '文件名' }).fill('事件年表.tl')
  // 手写后缀时预览旁注「按你输入的后缀创建」，不再追加所选格式的扩展名
  await expect(dialog.locator('.format-preview-note')).toHaveText('按你输入的后缀创建')
  await expect(dialog.locator('.format-preview-value')).toHaveText('事件年表.tl')
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(() => existsSync(join(novelDir(), '正文', '事件年表.tl')), { timeout: 10_000 }).toBe(true)
  const content = await readFile(join(novelDir(), '正文', '事件年表.tl'), 'utf-8')
  const parsed = JSON.parse(content) as { version: number; axis: string; items: unknown[] }
  expect(parsed.version).toBe(1)
  expect(parsed.axis).toBe('chapter')
  expect(Array.isArray(parsed.items)).toBe(true)
})

test('D1: 预设快捷方式隐藏已存在目录，手动同名输入被校验拦截', async () => {
  test.setTimeout(DESTRUCTIVE_TEST_TIMEOUT_MS)
  const dialog = workspace.getByRole('dialog', { name: '新建目录' })
  const input = dialog.getByPlaceholder('输入自定义目录名（可选）')
  const createBtn = dialog.getByRole('button', { name: '创建' })

  // 夹具已建满 helpers/workspace 的 NOVEL_DIRS 六项；清单里未落盘的顶层目录仍可选，
  // 2.0 作品类型隔离后小说项目目录清单不含「剧本」，故根级快捷方式恰余「伏笔」一项
  let menu = await openRootMenu()
  await menu.getByRole('menuitem', { name: '新建目录' }).click()
  await expect(dialog).toBeVisible()
  expect(await dialog.locator('.directory-option-name').allTextContents()).toEqual(['伏笔'])
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()

  // 删除卷纲后：卷纲回到快捷方式，已存在的正文/设计 等不再出现
  await deleteTopEntry('卷纲')
  menu = await openRootMenu()
  await menu.getByRole('menuitem', { name: '新建目录' }).click()
  await expect(dialog).toBeVisible()
  const chipNames = await dialog.locator('.directory-option-name').allTextContents()
  // 快捷方式顺序 = designCatalog 清单原序（小说清单产出顺序「总纲 → 卷纲 → … → 伏笔」）
  expect(chipNames).toEqual(['卷纲', '伏笔'])

  // 手动输入已存在的正文：行内校验反馈 + 提交禁用
  await input.fill('正文')
  await expect(dialog.getByText('同名文件或目录已存在')).toBeVisible()
  await expect(createBtn).toBeDisabled()
  // 改输缺失的卷纲：校验通过且可提交（手动输入与预设同口径落盘）
  await input.fill('卷纲')
  await expect(createBtn).toBeEnabled()
  await createBtn.click()
  await expect(dialog).toBeHidden()
  await expect(workspace.locator('.file-tree-node[data-tree-path="卷纲"]')).toBeVisible({ timeout: 10_000 })
})

test('D2: 全部顶层条目可删除，删空后可经预设与手动重建', async () => {
  test.setTimeout(DESTRUCTIVE_TEST_TIMEOUT_MS)
  // 受控目录与根级文件同权删除：按 DOM 顶层名逐个删除直至树空
  // （N 系列留下的根级/嵌套条目名称随用例演进而变，硬编码清单必然漂移）
  for (let guard = 0; guard < 20; guard++) {
    const names = await workspace.locator('.tree-content > .file-tree-node-wrapper > .file-tree-node .file-tree-name').allTextContents()
    if (names.length === 0) break
    await deleteTopEntry(names[0].trim())
  }
  await expect(workspace.locator('.tree-content > .file-tree-node-wrapper')).toHaveCount(0)
  await expect(workspace.locator('.section-btn')).toHaveCount(0)
  expect(existsSync(join(novelDir(), '正文'))).toBe(false)

  // 删空后预设全开：经快捷方式重建正文
  let menu = await openRootMenu()
  await menu.getByRole('menuitem', { name: '新建目录' }).click()
  const dialog = workspace.getByRole('dialog', { name: '新建目录' })
  await expect(dialog).toBeVisible()
  // 小说项目目录清单七项顶层目录全开（2.0 作品类型隔离：不含剧本专用目录；按目录认定清单逐条推出，不与实现同源）
  const chipNames = await dialog.locator('.directory-option-name').allTextContents()
  expect(chipNames).toEqual(['设计', '总纲', '卷纲', '章纲', '正文', '伏笔', '资料库'])
  // 按目录名精确取 chip：作用描述里也可能出现同名片段（如 章纲 的描述含「与正文同构」），
  // 按整块 chip 文本过滤会同时命中多枚（strict mode 违规）；可访问名以目录名开头，按前缀锚定唯一一枚
  await dialog.getByRole('button', { name: /^正文 / }).click()
  await expect(dialog.getByRole('button', { name: '创建' })).toBeEnabled()
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(dialog).toBeHidden()
  await expect(workspace.locator('.file-tree-node[data-tree-path="正文"]')).toBeVisible({ timeout: 10_000 })
  await expect(workspace.locator('.section-btn').filter({ hasText: '正文' })).toHaveCount(1)

  // 根级文件手动重建：自由命名原样落盘
  menu = await openRootMenu()
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  const fileDialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(fileDialog).toBeVisible()
  await fileDialog.getByRole('textbox', { name: '文件名' }).fill('开篇.txt')
  await fileDialog.getByRole('button', { name: '创建' }).click()
  await expect(fileDialog).toBeHidden()
  await expect(workspace.locator('.file-tree-node[data-tree-path="开篇.txt"]')).toBeVisible({ timeout: 10_000 })
  expect(existsSync(join(novelDir(), '开篇.txt'))).toBe(true)
})

test('N8: 根目录新建自定义目录 + 非内置目录默认推荐 .md（不输后缀自动补并打开）', async () => {
  test.setTimeout(90_000)
  // 根目录空白区右键 → 新建目录（支持任意自定义目录，非仅预设）
  const box = await workspace.locator('.sidebar-tree').boundingBox()
  expect(box).not.toBeNull()
  await workspace.mouse.click(box!.x + box!.width / 2, box!.y + box!.height - 24, { button: 'right' })
  await workspace.locator('.tree-context-menu').getByRole('menuitem', { name: '新建目录' }).click()
  const dirDialog = workspace.getByRole('dialog', { name: '新建目录' })
  await expect(dirDialog).toBeVisible()
  await dirDialog.getByPlaceholder('输入自定义目录名（可选）').fill('设定集')
  await dirDialog.getByRole('button', { name: '创建' }).click()
  await expect(dirDialog).toBeHidden()
  const dir = workspace.locator('.file-tree-node[data-tree-path="设定集"]')
  await expect(dir).toBeVisible({ timeout: 10_000 })

  // 非内置目录内新建文件：默认推荐 .md（另有思维导图 .mind），不输后缀自动补
  await dir.click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  const dialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.format-choice-chip')).toHaveCount(2)
  await expect(dialog.locator('.format-choice-chip').first()).toContainText('.md')
  await expect(dialog.locator('.format-choice-chip').nth(1)).toContainText('.mind')
  await dialog.getByRole('textbox', { name: '文件名' }).fill('设定说明')
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(dialog).toBeHidden()
  expect(existsSync(join(novelDir(), '设定集', '设定说明.md'))).toBe(true)
  // 新建后默认选中并打开
  await expect(workspace.locator('.file-tab.active')).toContainText('设定说明.md')
})
