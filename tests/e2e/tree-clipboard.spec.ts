/**
 * IDEA 式自由目录树的增量交互契约：
 * - 非文本文件在树中可见但点击不打开（仅支持文本预览提示，不产生标签页）
 * - 右键菜单复制/剪切/粘贴（粘贴-复制语义派生副本名；剪切为移动并清空剪贴板）
 * - 「复制路径」子菜单三形态：相对路径/绝对路径/文件名（绝对路径经主进程按窗口 cwd 解析）
 * - Ctrl+Shift+C 复制焦点节点绝对路径（IDEA 键位）
 * - Ctrl+C/Ctrl+X 复制/剪切：条目**绝对路径**同步写入**系统剪贴板**（粘贴到外部得到完整路径），
 *   树内粘贴仍是复制/移动操作（IDEA 语义，不读系统剪贴板）；剪切条目在树内变暗标记
 * - 左键拖拽移动（文件/目录同为放置目标为目录）；自身子树与文件节点不是有效落点
 * - 树空白区右键 = 合成根菜单：可新建/粘贴，无重命名/删除入口
 */
import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir as resolveNovelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(20_000)

let session: ElectronSession
let workspace: Page
const novelName = '树剪贴板验证'
const LONG_FILE = '一个用于验证超长路径预览头部省略号且保留文件名尾部的章节.md'
const LONG_REL = `资料库/超长名称验证目录/${LONG_FILE}`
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

/** 桩替换系统剪贴板写入并记录内容：渲染层经 navigator.clipboard 写真实系统剪贴板，
 *  读回受权限约束，断言以写入记录为准；原始实现存入 __origClipWrite 供后续用例还原 */
async function stubClipboard(page: Page) {
  await page.evaluate(() => {
    const win = window as unknown as { __clip?: string[]; __origClipWrite?: (text: string) => Promise<void> }
    win.__clip = []
    if (!win.__origClipWrite) win.__origClipWrite = navigator.clipboard.writeText.bind(navigator.clipboard)
    navigator.clipboard.writeText = (text: string) => {
      win.__clip!.push(text)
      return Promise.resolve()
    }
  })
}

/** 还原真实剪贴板实现（T6-T9 的桩只影响被替换后的页面生命周期，系统剪贴板用例必须先还原） */
async function restoreClipboard(page: Page) {
  await page.evaluate(() => {
    const win = window as unknown as { __origClipWrite?: (text: string) => Promise<void> }
    if (win.__origClipWrite) navigator.clipboard.writeText = win.__origClipWrite
  })
}

async function lastClip(page: Page): Promise<string> {
  return page.evaluate(() => {
    const arr = (window as unknown as { __clip?: string[] }).__clip ?? []
    return arr[arr.length - 1] ?? ''
  })
}

/** 向指定树节点派发 keydown（与 tree-contract.spec.ts 同款：真实使用中 keydown 目标即焦点节点） */
async function pressOnNode(path: string, key: string, ctrl = false) {
  await workspace.locator(`.file-tree-node[data-tree-path="${path}"]`).evaluate(
    (element, payload) => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key: payload.key, ctrlKey: payload.ctrl, bubbles: true, cancelable: true }))
    },
    { key, ctrl },
  )
}

/** 确保目录处于展开态（子节点在 DOM 才可派发事件；点击是切换语义，先查后点避免误折叠） */
async function ensureExpanded(dirPath: string, childPath: string) {
  const child = workspace.locator(`.file-tree-node[data-tree-path="${childPath}"]`)
  if (await child.isVisible().catch(() => false)) return
  await workspace.locator(`.file-tree-node[data-tree-path="${dirPath}"]`).click()
  await expect(child).toBeVisible({ timeout: 5_000 }).catch(() => undefined)
}

test.beforeAll(async () => {
  // 文件级 20s 预算只覆盖单条树/剪贴板断言；本钩子含建书收敛 + 夹具落盘 + 工作台首帧门控，
  // 预算须按 helpers/workspace 的建书型作用域口径（NOVEL_SETUP_TIMEOUT_MS）
  test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)
  session = await launchElectronSession('tree-clipboard')
  // 先经 UI 注册小说记录（novels.json），夹具文件再落盘，列表才可见可打开
  await createNovelViaUI(session.page, novelName)
  await mkdir(join(novelDir(), '正文'), { recursive: true })
  await writeFile(join(novelDir(), '正文', '源章.txt'), '剪贴板源文件内容。', 'utf-8')
  await writeFile(join(novelDir(), '正文', '移动章.txt'), '待剪切移动的内容。', 'utf-8')
  await writeFile(join(novelDir(), '正文', '插图.png'), PNG_BYTES)
  // 二进制门控夹具：zip 非图片扩展名（image 标记为 false 且 text:false）→ 点击走「仅支持文本预览」提示；
  // png 夹具改走图片只读预览标签（image-preview 新契约），两者职责分离各钉一条
  await writeFile(join(novelDir(), '正文', '附件.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]))
  // 超长路径夹具：预览列「头部省略 + 尾部关键段保留」契约（T9）
  await mkdir(join(novelDir(), '资料库', '超长名称验证目录'), { recursive: true })
  await writeFile(join(novelDir(), LONG_REL), '超长路径夹具内容。', 'utf-8')
  // 拖拽移动夹具：可整体搬移的目录（T13）
  await mkdir(join(novelDir(), '资料库', '临时目录'), { recursive: true })
  await writeFile(join(novelDir(), '资料库', '临时目录', '内文件.txt'), '目录搬移夹具。', 'utf-8')
  await openWorkspace()
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
})
test.afterAll(async () => { await closeElectronSession(session) })

test('T1: 图片走只读预览标签，非文本二进制在树中可见但点击不打开并给出文本预览门控提示', async () => {
  // 图片契约：点击 png 打开 image-preview 只读标签（不建文本缓冲），标签名可见
  const imageNode = workspace.locator('.file-tree-node[data-tree-path="正文/插图.png"]')
  await expect(imageNode).toBeVisible({ timeout: 10_000 })
  await imageNode.click()
  await expect(workspace.locator('.image-preview')).toBeVisible({ timeout: 10_000 })
  await expect(workspace.locator('.file-tab').filter({ hasText: '插图.png' })).toBeVisible()
  // 二进制契约：zip 点击不产生标签，仅给出文本预览门控提示
  const binaryNode = workspace.locator('.file-tree-node[data-tree-path="正文/附件.zip"]')
  await expect(binaryNode).toBeVisible({ timeout: 10_000 })
  await binaryNode.click()
  await expect(workspace.locator('.n-message').filter({ hasText: '仅支持文本文件格式的预览' })).toBeVisible({ timeout: 5_000 })
  await expect(workspace.locator('.file-tab').filter({ hasText: '附件.zip' })).toHaveCount(0)
  // 文本文件同路径点击正常打开（门控只拦非文本）
  await workspace.locator('.file-tree-node[data-tree-path="正文/源章.txt"]').click()
  await expect(workspace.locator('.file-tab').filter({ hasText: '源章.txt' })).toBeVisible()
})

test('T2: 复制-粘贴保留源文件，重复粘贴派生副本名', async () => {
  const menu = await openMenuOn('正文/源章.txt')
  await menu.getByRole('menuitem', { name: '复制', exact: true }).click()
  await expect(workspace.locator('.tree-context-menu')).toBeHidden()
  const targetMenu = await openMenuOn('资料库')
  await targetMenu.getByRole('menuitem', { name: '粘贴' }).click()
  await expect.poll(() => existsSync(join(novelDir(), '资料库', '源章.txt')), { timeout: 10_000 }).toBe(true)
  expect(existsSync(join(novelDir(), '正文', '源章.txt'))).toBe(true)
  // 剪贴板在复制语义下保留：再次粘贴派生「- 副本」
  const again = await openMenuOn('资料库')
  await again.getByRole('menuitem', { name: '粘贴' }).click()
  await expect.poll(() => existsSync(join(novelDir(), '资料库', '源章 - 副本.txt')), { timeout: 10_000 }).toBe(true)
})

test('T3: 剪切-粘贴为移动，源消失且剪贴板清空', async () => {
  const menu = await openMenuOn('正文/移动章.txt')
  await menu.getByRole('menuitem', { name: '剪切' }).click()
  const targetMenu = await openMenuOn('资料库')
  await targetMenu.getByRole('menuitem', { name: '粘贴' }).click()
  await expect.poll(() => existsSync(join(novelDir(), '资料库', '移动章.txt')), { timeout: 10_000 }).toBe(true)
  await expect.poll(() => existsSync(join(novelDir(), '正文', '移动章.txt')), { timeout: 10_000 }).toBe(false)
  // 剪切语义粘贴后剪贴板清空：目录菜单不再出现粘贴入口
  const after = await openMenuOn('资料库')
  await expect(after.getByRole('menuitem', { name: '粘贴' })).toHaveCount(0)
})

test('T4: 树空白区右键为合成根菜单，可在根级新建文件', async () => {
  await workspace.mouse.click(1, 1)
  await expect(workspace.locator('.tree-context-menu')).toBeHidden()
  const tree = workspace.locator('.sidebar-tree')
  const box = await tree.boundingBox()
  expect(box).not.toBeNull()
  // 空白区前提：树内容高度 < 容器高度。夹具展开正文后内容恰好充满容器（末行 AGENTS.md 贴底），
  // 底部无空白可点；先折叠正文目录使内容收敛，空白区坐标由 scrollHeight 派生（内容下缘 +8px）
  if (await tree.locator('.file-tree-node[data-tree-path="正文/插图.png"]').isVisible().catch(() => false)) {
    await tree.locator('.file-tree-node[data-tree-path="正文"]').click()
    await expect(tree.locator('.file-tree-node[data-tree-path="正文/插图.png"]')).toBeHidden({ timeout: 5_000 })
  }
  await tree.evaluate(el => { el.scrollTop = 0 })
  const pt = await tree.evaluate(el => {
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + Math.min(el.scrollHeight + 8, el.clientHeight - 6) }
  })
  await workspace.mouse.click(pt.x, pt.y, { button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '新建文件' })).toHaveCount(1)
  await expect(menu.getByRole('menuitem', { name: '新建目录' })).toHaveCount(1)
  // 合成根无磁盘实体：重命名/删除入口不渲染
  await expect(menu.getByRole('menuitem', { name: '重命名' })).toHaveCount(0)
  await expect(menu.getByRole('menuitem', { name: '删除' })).toHaveCount(0)
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  const dialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: '文件名' }).fill('根级笔记.txt')
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(() => existsSync(join(novelDir(), '根级笔记.txt')), { timeout: 10_000 }).toBe(true)
  // 恢复前置布局：本用例为制造空白区折叠了正文，后续用例（T6 复制路径）依赖正文节点可见
  await tree.locator('.file-tree-node[data-tree-path="正文"]').click()
  await expect(tree.locator('.file-tree-node[data-tree-path="正文/源章.txt"]')).toBeVisible({ timeout: 5_000 })
})

test('T5: 选择工作空间文件弹窗排除非文本文件与 AGENTS.md', async () => {
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.locator('.topbar-btn[title="AI 助手（Ctrl+J）"]').click()
    await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
  }
  await workspace.getByRole('button', { name: '添加工作空间文件' }).click()
  const scopeTree = workspace.locator('.workspace-scope-tree')
  // 可注入子集：文本文件在列（T2 的粘贴副本使同名节点存在多个，取首个即可）
  await expect(scopeTree.getByText('源章.txt', { exact: true }).first()).toBeVisible()
  // 非文本与恒注入指令文件不进入候选
  await expect(scopeTree.getByText('插图.png', { exact: true })).toHaveCount(0)
  await expect(scopeTree.getByText('AGENTS.md', { exact: true })).toHaveCount(0)
  await workspace.getByRole('button', { name: '取消' }).click()
  await expect(scopeTree).toBeHidden()
})

test('T6: 复制路径子菜单复制相对/绝对/文件名三形态', async () => {
  await stubClipboard(workspace)
  const menu = await openMenuOn('正文/源章.txt')
  await menu.getByRole('menuitem', { name: '复制路径' }).hover()
  const submenu = workspace.locator('.path-submenu')
  await expect(submenu).toBeVisible()
  // 预览列：相对路径/文件名同步全量展示；绝对路径随开菜单预取落地，不得恒空（回归钉）
  await expect(submenu.getByRole('menuitem', { name: '相对路径' }).locator('.path-value')).toHaveText('正文/源章.txt')
  await expect(submenu.getByRole('menuitem', { name: '文件名' }).locator('.path-value')).toHaveText('源章.txt')
  await expect(submenu.getByRole('menuitem', { name: '绝对路径' }).locator('.path-value')).not.toHaveText('')
  await submenu.getByRole('menuitem', { name: '相对路径' }).click()
  expect(await lastClip(workspace)).toBe('正文/源章.txt')
  await expect(workspace.locator('.n-message').filter({ hasText: '路径已复制到剪贴板' })).toBeVisible()

  const absMenu = await openMenuOn('正文/源章.txt')
  await absMenu.getByRole('menuitem', { name: '复制路径' }).hover()
  await workspace.locator('.path-submenu').getByRole('menuitem', { name: '绝对路径' }).click()
  // 绝对路径经主进程 IPC 解析后写剪贴板：轮询等待写入落地（相对/文件名无 IPC 同步落地）
  await expect.poll(() => lastClip(workspace), { timeout: 5_000 }).toBe(join(novelDir(), '正文', '源章.txt'))

  const nameMenu = await openMenuOn('正文/源章.txt')
  await nameMenu.getByRole('menuitem', { name: '复制路径' }).hover()
  await workspace.locator('.path-submenu').getByRole('menuitem', { name: '文件名' }).click()
  expect(await lastClip(workspace)).toBe('源章.txt')
})

test('T7: 合成根菜单可复制绝对路径，相对路径/文件名点击不写剪贴板', async () => {
  await stubClipboard(workspace)
  await workspace.mouse.click(1, 1)
  await expect(workspace.locator('.tree-context-menu')).toBeHidden()
  // 合成根菜单经容器 contextmenu 事件打开：空白区坐标随树滚动/布局变化不稳定
  // （真实坐标空白区右键由 T4 覆盖；本用例聚焦根节点的路径复制语义）
  await workspace.locator('.sidebar-tree').dispatchEvent('contextmenu', { clientX: 320, clientY: 420 })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '复制路径' }).hover()
  const submenu = workspace.locator('.path-submenu')
  // 合成根的绝对路径预览（= 小说根目录）随开菜单预取落地，不得恒空
  await expect(submenu.getByRole('menuitem', { name: '绝对路径' }).locator('.path-value')).not.toHaveText('')
  await expect(submenu).toBeVisible()
  // 合成根（'.'）的相对路径/文件名为无意义操作：点击不写剪贴板且菜单保留可重试
  await submenu.getByRole('menuitem', { name: '相对路径' }).click()
  expect(await lastClip(workspace)).toBe('')
  await expect(menu).toBeVisible()
  await submenu.getByRole('menuitem', { name: '绝对路径' }).click()
  await expect.poll(() => lastClip(workspace), { timeout: 5_000 }).toBe(novelDir())
})

test('T8: Ctrl+Shift+C 复制焦点节点绝对路径', async () => {
  await stubClipboard(workspace)
  // 列表窗口可能仍为 OS 前台窗口：Chromium 对非激活窗口的程序化 focus 延迟生效，先激活工作台窗口
  await workspace.bringToFront()
  // 漫游 tabindex 首帧仅首节点 tabindex=0（ensureRovingStation）：先点击首节点初始化漫游站，
  // 其余节点才获得 tabindex=-1 可被点击聚焦；目录节点点击只展开/折叠、不开标签，
  // 无 CodeMirror 夺焦竞态（文件节点点击会激活标签并异步夺焦到编辑器）
  await workspace.locator('.file-tree-node').first().click()
  const dirNode = workspace.locator('.file-tree-node[data-tree-path="正文"]')
  await dirNode.click()
  await expect(dirNode).toBeFocused()
  await workspace.keyboard.press('Control+Shift+C')
  await expect.poll(() => lastClip(workspace), { timeout: 5_000 }).toBe(join(novelDir(), '正文'))
})

test('T9: 超长路径预览中部省略且头尾关键段保留，子菜单宽度受限', async () => {
  await stubClipboard(workspace)
  await workspace.locator('.file-tree-node[data-tree-path="资料库"]').click()
  await workspace.locator('.file-tree-node[data-tree-path="资料库/超长名称验证目录"]').click()
  const menu = await openMenuOn(LONG_REL)
  await menu.getByRole('menuitem', { name: '复制路径' }).hover()
  const submenu = workspace.locator('.path-submenu')
  await expect(submenu).toBeVisible()
  // 宽度契约：右侧展开弹窗受限（CSS max-width 600px + 边框容差）
  const box = await submenu.boundingBox()
  expect(box!.width).toBeLessThanOrEqual(602)
  const relText = (await submenu.getByRole('menuitem', { name: '相对路径' }).locator('.path-value').textContent()) ?? ''
  // 中部省略：头部根段与末段（文件名，关键部分）完整保留，省略号只折叠中间目录段
  expect(relText.startsWith('资料库/')).toBe(true)
  expect(relText.endsWith(LONG_FILE)).toBe(true)
  expect(relText).toContain('…')
  // 复制入口不受展示截断影响：剪贴板为全量相对路径
  await submenu.getByRole('menuitem', { name: '相对路径' }).click()
  await expect.poll(() => lastClip(workspace), { timeout: 5_000 }).toBe(LONG_REL)
})

/** 读取真实系统剪贴板（主进程 Electron clipboard 模块）：渲染层 navigator.clipboard.writeText
 *  写入的就是它——「粘贴到外部得到条目全路径」这条 IDEA 语义即由本通道兑现 */
async function systemClipboardText(): Promise<string> {
  return session.app.evaluate(({ clipboard }) => clipboard.readText())
}

test('T10: Ctrl+C 复制树条目：系统剪贴板得到条目绝对路径（粘贴到外部即完整路径）', async () => {
  // 系统剪贴板用例预算：跨进程剪贴板调用与 DnD 在满载宿主上比键盘断言慢一个量级
  test.setTimeout(60_000)
  await restoreClipboard(workspace)
  await workspace.bringToFront()
  // 前置：navigator.clipboard 可用（file:// 为安全上下文，Electron 恒成立）
  expect(await workspace.evaluate(() => typeof navigator.clipboard?.writeText)).toBe('function')
  await session.app.evaluate(({ clipboard }) => clipboard.writeText('剪贴板哨兵'))
  // T8 点击过正文目录节点（切换语义 → 折叠）：子节点需在 DOM 才可派发事件
  await ensureExpanded('正文', '正文/源章.txt')
  await pressOnNode('正文/源章.txt', 'c', true)
  await expect.poll(systemClipboardText, { timeout: 5_000 }).toBe(join(novelDir(), '正文', '源章.txt'))
  // 目录同口径：目录绝对路径进系统剪贴板
  await pressOnNode('资料库', 'c', true)
  await expect.poll(systemClipboardText, { timeout: 5_000 }).toBe(join(novelDir(), '资料库'))
})

test('T11: Ctrl+X 剪切：条目绝对路径进系统剪贴板 + 树内变暗标记；Ctrl+V 到目标目录完成移动', async () => {
  test.setTimeout(60_000)
  await restoreClipboard(workspace)
  await workspace.bringToFront()
  // T3 已把移动章剪切到资料库：本次从资料库剪切到总纲（再验一次跨目录移动）
  await ensureExpanded('资料库', '资料库/移动章.txt')
  await pressOnNode('资料库/移动章.txt', 'x', true)
  // 系统剪贴板得到条目绝对路径
  await expect.poll(systemClipboardText, { timeout: 5_000 }).toBe(join(novelDir(), '资料库', '移动章.txt'))
  // 剪切待移动的树内视觉态（IDEA 式变暗）
  const cutNode = workspace.locator('.file-tree-node[data-tree-path="资料库/移动章.txt"]')
  await expect(cutNode).toHaveClass(/is-cut/)
  // Ctrl+V 到目标目录：移动（源消失、目标出现），剪贴板清空后变暗标记消失
  await pressOnNode('总纲', 'v', true)
  await expect.poll(() => existsSync(join(novelDir(), '总纲', '移动章.txt')), { timeout: 10_000 }).toBe(true)
  await expect.poll(() => existsSync(join(novelDir(), '资料库', '移动章.txt')), { timeout: 10_000 }).toBe(false)
  await expect(cutNode).toHaveCount(0)
})

test('T12: 右键「复制」同样写绝对路径到系统剪贴板；「粘贴」仍以树内台账复制文件', async () => {
  test.setTimeout(60_000)
  await restoreClipboard(workspace)
  await session.app.evaluate(({ clipboard }) => clipboard.writeText('哨兵二'))
  const menu = await openMenuOn('资料库/源章.txt')
  await menu.getByRole('menuitem', { name: '复制', exact: true }).click()
  await expect.poll(systemClipboardText, { timeout: 5_000 }).toBe(join(novelDir(), '资料库', '源章.txt'))
  // 树内粘贴：复制语义（保留源）——系统剪贴板内容不参与树内落盘判定
  const targetMenu = await openMenuOn('总纲')
  await targetMenu.getByRole('menuitem', { name: '粘贴' }).click()
  await expect.poll(() => existsSync(join(novelDir(), '总纲', '源章.txt')), { timeout: 10_000 }).toBe(true)
  expect(existsSync(join(novelDir(), '资料库', '源章.txt'))).toBe(true)
})

test('T13: 左键拖拽移动文件与目录；自身子树与文件节点不是有效落点', async () => {
  test.setTimeout(60_000)
  // 1) 文件拖入目录：移动（源消失）
  const volumeDir = workspace.locator('.file-tree-node[data-tree-path="卷纲"]')
  await ensureExpanded('资料库', '资料库/源章.txt')
  const sourceFile = workspace.locator('.file-tree-node[data-tree-path="资料库/源章.txt"]')
  await expect(sourceFile).toBeVisible({ timeout: 10_000 })
  await sourceFile.dragTo(volumeDir)
  await expect.poll(() => existsSync(join(novelDir(), '卷纲', '源章.txt')), { timeout: 10_000 }).toBe(true)
  await expect.poll(() => existsSync(join(novelDir(), '资料库', '源章.txt')), { timeout: 10_000 }).toBe(false)

  // 2) 目录整体拖入目录：子树随迁
  const outlineDir = workspace.locator('.file-tree-node[data-tree-path="总纲"]')
  const tempDir = workspace.locator('.file-tree-node[data-tree-path="资料库/临时目录"]')
  await expect(tempDir).toBeVisible({ timeout: 10_000 })
  await tempDir.dragTo(outlineDir)
  await expect.poll(() => existsSync(join(novelDir(), '总纲', '临时目录', '内文件.txt')), { timeout: 10_000 }).toBe(true)
  await expect.poll(() => existsSync(join(novelDir(), '资料库', '临时目录')), { timeout: 10_000 }).toBe(false)

  // 3) 无效落点：拖进自身子树被主进程拒绝（目录仍在原处）
  await ensureExpanded('总纲', '总纲/临时目录')
  const movedTemp = workspace.locator('.file-tree-node[data-tree-path="总纲/临时目录"]')
  await expect(movedTemp).toBeVisible({ timeout: 10_000 })
  await outlineDir.dragTo(movedTemp)
  await expect(workspace.locator('.n-message').filter({ hasText: '不能将目录移动到自身或其子目录内' })).toBeVisible({ timeout: 10_000 })
  expect(existsSync(join(novelDir(), '总纲', '临时目录', '内文件.txt'))).toBe(true)

  // 4) 文件节点不是放置目标：拖上去不产生移动也不报错
  await ensureExpanded('正文', '正文/插图.png')
  await movedTemp.dragTo(workspace.locator('.file-tree-node[data-tree-path="正文/插图.png"]'), { force: true })
  await workspace.waitForTimeout(600)
  expect(existsSync(join(novelDir(), '总纲', '临时目录', '内文件.txt'))).toBe(true)
  expect(existsSync(join(novelDir(), '正文', '插图.png'))).toBe(true)
})
