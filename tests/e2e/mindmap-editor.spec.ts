/**
 * 思维导图（.mind, JSON 存储）e2e：markmap 画布 + JSON 源码双模式。
 *
 * 覆盖矩阵（对齐 MindmapEditor.vue / mindmap-format.ts / mindmap-nav.ts 全行为面）：
 * - MIND 徽章与打开路由（导图编辑器而非 CodeMirror）；画布渲染节点树与底部状态行；
 * - 点选节点（选中描边 + 面包屑）与空白取消；
 * - Tab 加子节点 / Enter 加兄弟 / Ctrl+Enter 添加上级 / Delete 删除子树（确认框）→ 写回磁盘 JSON；
 * - 双击就地编辑（标题 + 正文）；Alt+↑/↓ 同级重排；方向键导航（↑/↓ 可见序、← 父、→ 首个子节点）；
 * - 拖到另一节点上换父（拒绝拖进自身/后代）；右键菜单结构操作；
 * - 圆圈折叠：折叠态在结构化变更后按节点身份保持；折叠全部/展开全部；
 * - 源码模式：非法 JSON 阻断、合法编辑自动落盘、应用并返回；外部写入热刷新；撤销/重做。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = '思维导图验证'
const MIND_REL = '资料库/导图.mind'
const FOLD_REL = '资料库/折叠图.mind'
const PARENT_REL = '资料库/上级图.mind'
const MIND_CONTENT = JSON.stringify({
  version: 1,
  title: '根',
  children: [
    { title: '起', children: [{ title: '甲一' }] },
    { title: '承' },
  ],
}, null, 2) + '\n'
const FOLD_CONTENT = JSON.stringify({
  version: 1,
  title: '折叠根',
  children: [
    { title: '一', children: [{ title: '一甲', children: [{ title: '一甲一' }] }] },
    { title: '二' },
  ],
}, null, 2) + '\n'
const PARENT_CONTENT = JSON.stringify({
  version: 1,
  title: '上级根',
  children: [
    { title: '子', children: [{ title: '孙子' }] },
    { title: '旁支' },
  ],
}, null, 2) + '\n'

interface MindNode {
  title: string
  body?: string
  children?: MindNode[]
}
interface MindFile {
  version: number
  title: string
  body?: string
  children?: MindNode[]
}

let session: ElectronSession
let page: Page
let cwd = ''

test.beforeAll(async () => {
  session = await launchElectronSession('mindmap-editor')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, '资料库'), { recursive: true })
  await writeFile(join(cwd, MIND_REL), MIND_CONTENT, 'utf-8')
  await writeFile(join(cwd, FOLD_REL), FOLD_CONTENT, 'utf-8')
  await writeFile(join(cwd, PARENT_REL), PARENT_CONTENT, 'utf-8')

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
  // 底栏版本抽屉自动展开会挤压画布，统一收起保证取景与点击稳定
  const collapse = page.locator('.timeline-collapse')
  if ((await collapse.getAttribute('aria-expanded')) === 'true') await collapse.click()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

/** 经分区快捷导航 + 树节点打开文件；目标节点不可见时先展开其父目录 */
async function openFromData(relPath: string): Promise<void> {
  await page.locator('.section-btn').filter({ hasText: '资料' }).click()
  const node = page.locator(`.file-tree-node[data-tree-path="${relPath}"]`)
  if (!(await node.isVisible().catch(() => false))) {
    const slash = relPath.lastIndexOf('/')
    await page.locator(`.file-tree-node[data-tree-path="${relPath.slice(0, slash)}"]`).click()
  }
  await node.click()
  await collapseVersionDrawer()
}

async function readMind(relPath: string): Promise<MindFile> {
  return JSON.parse(await readFile(join(cwd, relPath), 'utf-8')) as MindFile
}

function titles(nodes: MindNode[] | undefined): string[] {
  return (nodes ?? []).map(node => node.title)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 精确匹配节点标题（子串匹配会把「承」错配到「承一」；节点带正文时 g 的全文含正文，须按标题元素匹配） */
function node(title: string) {
  return page.locator('g.markmap-node').filter({
    has: page.locator('span.ink-mm-title', { hasText: new RegExp(`^${escapeRegExp(title)}$`) }),
  }).first()
}

/** 节点正文标题元素（foreignObject 内的小盒）：点位精确、不受外层 g 大盒影响 */
function nodeTitle(title: string) {
  return node(title).locator('span.ink-mm-title').first()
}
/** 收起底部版本抽屉，给画布让出整片高度（抽屉自动展开会挤压导图并改变取景） */
async function collapseVersionDrawer(): Promise<void> {
  const button = page.locator('.timeline-collapse')
  if ((await button.getAttribute('aria-expanded')) === 'true') {
    await button.click()
    await expect(button).toHaveAttribute('aria-expanded', 'false')
  }
}

async function selectNode(title: string): Promise<void> {
  await nodeTitle(title).click()
  await expect(node(title)).toHaveClass(/is-selected/)
}

/** 打开节点的就地编辑器（双击）并提交标题与正文 */
async function editNode(title: string, next: { title: string; body?: string }): Promise<void> {
  await nodeTitle(title).dblclick()
  const editor = page.locator('.mindmap-node-editor')
  await expect(editor).toBeVisible()
  await editor.locator('input').fill(next.title)
  if (next.body !== undefined) await editor.locator('textarea').fill(next.body)
  await editor.getByRole('button', { name: '确定' }).click()
  await expect(editor).toBeHidden()
}

test('MM-01: 目录树 MIND 徽章；.mind 打开导图编辑器并渲染节点与状态行', async () => {
  await openFromData(MIND_REL)
  await expect(page.locator(`.file-tree-node[data-tree-path="${MIND_REL}"] .ink-doc-badge`)).toHaveText('MIND')
  await expect(page.locator('.mindmap-editor')).toBeVisible()
  await expect(page.locator('.file-tab.active')).toContainText('导图.mind')
  // markmap 渲染：根 + 起 + 甲一 + 承 共 4 个节点
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(4)
  await expect(page.locator('.mindmap-editor')).toContainText('甲一')
  await expect(page.locator('.mindmap-status')).toContainText('节点 4')
})

test('MM-02: 点选节点（选中描边 + 面包屑）；Tab 加子节点并就地命名，写回磁盘', async () => {
  await openFromData(MIND_REL)
  await expect(node('承')).toBeVisible()
  await selectNode('承')
  await expect(page.locator('.mindmap-status')).toContainText('当前：根 / 承')
  // Tab：在选中节点下加子节点并进入就地编辑
  await page.locator('.mindmap-editor').press('Tab')
  const editor = page.locator('.mindmap-node-editor')
  await expect(editor).toBeVisible()
  await editor.locator('input').fill('承一')
  await editor.locator('textarea').fill('承接段的展开')
  await editor.getByRole('button', { name: '确定' }).click()
  await expect(editor).toBeHidden()
  await expect.poll(async () => {
    const doc = await readMind(MIND_REL)
    const child = doc.children?.find(entry => entry.title === '承')?.children?.[0]
    return child ? { title: child.title, body: child.body } : null
  }, { timeout: 10_000 }).toEqual({ title: '承一', body: '承接段的展开' })
  // 空白处点击取消选中
  await page.locator('.mindmap-svg').click({ position: { x: 8, y: 8 } })
  await expect(page.locator('.mindmap-status')).not.toContainText('当前：')
})

test('MM-03: Enter 加兄弟节点；Delete 删除子树（确认框）写回磁盘', async () => {
  await openFromData(MIND_REL)
  await selectNode('起')
  await page.locator('.mindmap-editor').press('Enter')
  const editor = page.locator('.mindmap-node-editor')
  await expect(editor).toBeVisible()
  await editor.locator('input').fill('起后')
  await editor.getByRole('button', { name: '确定' }).click()
  await expect.poll(async () => titles((await readMind(MIND_REL)).children), { timeout: 10_000 }).toEqual(['起', '起后', '承'])
  // 删除「起后」（无子节点不弹确认）
  await selectNode('起后')
  await page.locator('.mindmap-editor').press('Delete')
  await expect.poll(async () => titles((await readMind(MIND_REL)).children), { timeout: 10_000 }).toEqual(['起', '承'])
  // 删除带子树的「承」（有子节点：应用内确认框，非原生弹窗）
  await selectNode('承')
  await page.locator('.mindmap-editor').press('Delete')
  const removeDialog = page.locator('.n-dialog').filter({ hasText: '删除子树' })
  await expect(removeDialog).toBeVisible()
  await removeDialog.getByRole('button', { name: '删除' }).click()
  await expect(removeDialog).toBeHidden()
  await expect.poll(async () => titles((await readMind(MIND_REL)).children), { timeout: 10_000 }).toEqual(['起'])
  await expect(node('承一')).toHaveCount(0)
})

test('MM-04: 双击就地编辑标题与正文；右键菜单结构操作', async () => {
  await openFromData(MIND_REL)
  await editNode('甲一', { title: '甲一改', body: '新的正文' })
  await expect.poll(async () => {
    const child = (await readMind(MIND_REL)).children?.[0]?.children?.[0]
    return child ? { title: child.title, body: child.body } : null
  }, { timeout: 10_000 }).toEqual({ title: '甲一改', body: '新的正文' })
  // 右键菜单：加兄弟节点（在甲一改后插入并进入编辑）
  await nodeTitle('甲一改').click({ button: 'right' })
  await expect(page.locator('.mindmap-menu')).toBeVisible()
  await page.locator('.mindmap-menu-item').filter({ hasText: '添加兄弟节点' }).click()
  const editor = page.locator('.mindmap-node-editor')
  await expect(editor).toBeVisible()
  await editor.locator('input').fill('甲二')
  await editor.getByRole('button', { name: '确定' }).click()
  await expect.poll(async () => titles((await readMind(MIND_REL)).children?.[0]?.children), { timeout: 10_000 }).toEqual(['甲一改', '甲二'])
})

test('MM-05: Alt+↑/↓ 同级重排；方向键导航（父/子/可见序）', async () => {
  await openFromData(MIND_REL)
  await selectNode('甲二')
  await page.locator('.mindmap-editor').press('Alt+ArrowUp')
  await expect.poll(async () => titles((await readMind(MIND_REL)).children?.[0]?.children), { timeout: 10_000 }).toEqual(['甲二', '甲一改'])
  await page.locator('.mindmap-editor').press('Alt+ArrowDown')
  await expect.poll(async () => titles((await readMind(MIND_REL)).children?.[0]?.children), { timeout: 10_000 }).toEqual(['甲一改', '甲二'])
  // 导航：← 回父（起），↓ 到下一个可见节点（甲一改），→ 无子节点保持不动
  await page.locator('.mindmap-editor').press('ArrowLeft')
  await expect(page.locator('.mindmap-status')).toContainText('当前：根 / 起')
  await page.locator('.mindmap-editor').press('ArrowDown')
  await expect(page.locator('.mindmap-status')).toContainText('当前：根 / 起 / 甲一改')
  await page.locator('.mindmap-editor').press('ArrowRight')
  await expect(page.locator('.mindmap-status')).toContainText('当前：根 / 起 / 甲一改')
})

test('MM-06: 拖到另一节点上换父；拖进自身后代被拒绝', async () => {
  await openFromData(MIND_REL)
  await expect(node('甲二')).toBeVisible()
  const from = await nodeTitle('甲二').boundingBox()
  const to = await nodeTitle('甲一改').boundingBox()
  expect(from).not.toBeNull()
  expect(to).not.toBeNull()
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2)
  await page.mouse.down()
  await page.mouse.move(from!.x + from!.width / 2 + 10, from!.y + from!.height / 2 + 10, { steps: 3 })
  await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 12 })
  await expect(page.locator('g.markmap-node.is-drop-target')).toHaveCount(1)
  await page.mouse.up()
  await expect.poll(async () => {
    const doc = await readMind(MIND_REL)
    const qi = doc.children?.find(entry => entry.title === '起')
    return {
      起: titles(qi?.children),
      甲一改: titles(qi?.children?.find(entry => entry.title === '甲一改')?.children),
    }
  }, { timeout: 10_000 }).toEqual({ 起: ['甲一改'], 甲一改: ['甲二'] })
  // 拖父到自己后代（无效目标）：不出现落点高亮、文件不变
  const parentBox = await nodeTitle('甲一改').boundingBox()
  const childBox = await nodeTitle('甲二').boundingBox()
  await page.mouse.move(parentBox!.x + parentBox!.width / 2, parentBox!.y + parentBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(parentBox!.x + parentBox!.width / 2 + 10, parentBox!.y + parentBox!.height / 2 + 10, { steps: 3 })
  await page.mouse.move(childBox!.x + childBox!.width / 2, childBox!.y + childBox!.height / 2, { steps: 12 })
  await expect(page.locator('g.markmap-node.is-drop-target')).toHaveCount(0)
  await page.mouse.up()
  await page.waitForTimeout(600)
  const doc = await readMind(MIND_REL)
  const qi = doc.children?.find(entry => entry.title === '起')
  expect(titles(qi?.children)).toEqual(['甲一改'])
  expect(titles(qi?.children?.find(entry => entry.title === '甲一改')?.children)).toEqual(['甲二'])
})

test('MM-07: 折叠态按节点身份跨结构化变更保持；折叠全部/展开全部', async () => {
  await openFromData(FOLD_REL)
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(5)
  // 圆圈折叠「一」：其子树（一甲/一甲一）隐藏
  await node('一').locator('circle').click()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(3)
  // 在别处做结构变更（重命名「二」）后，折叠态必须还在「一」上
  await editNode('二', { title: '二改' })
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(3)
  await expect(node('一甲')).toHaveCount(0)
  // 展开该节点（再点圆圈）→ 子树回来
  await node('一').locator('circle').click()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(5)
  // 折叠全部 → 只剩根与第一层；展开全部 → 全部可见（视图操作不落盘）
  const before = await readFile(join(cwd, FOLD_REL), 'utf-8')
  await page.getByRole('button', { name: '折叠全部' }).click()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(3)
  await page.getByRole('button', { name: '展开全部' }).click()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(5)
  await page.waitForTimeout(600)
  expect(await readFile(join(cwd, FOLD_REL), 'utf-8')).toBe(before)
})

test('MM-08: 源码模式展示实际 JSON；非法阻断；合法编辑自动落盘并回图渲染', async () => {
  await openFromData(MIND_REL)
  await page.getByRole('button', { name: '源码' }).click()
  await expect(page.locator('.json-source-pane')).toBeVisible()
  await expect(page.locator('.json-source-editor .cm-content')).toContainText('"version": 1')
  const before = await readFile(join(cwd, MIND_REL), 'utf-8')
  await page.locator('.json-source-editor .cm-content').click()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('{ 坏掉的 JSON')
  await expect(page.locator('.json-source-notice')).toContainText('JSON 语法错误')
  await expect(page.locator('.json-source-foot').getByRole('button', { name: '保存' })).toBeDisabled()
  await page.waitForTimeout(600)
  expect(await readFile(join(cwd, MIND_REL), 'utf-8')).toBe(before)
  // 合法编辑（追加一条）自动落盘
  const doc = await readMind(MIND_REL)
  const next = JSON.stringify({
    ...doc,
    children: [...(doc.children ?? []), { title: '源码新增节点' }],
  }, null, 2) + '\n'
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(next)
  await expect.poll(async () => titles((await readMind(MIND_REL)).children), { timeout: 10_000 }).toContain('源码新增节点')
  await page.getByRole('button', { name: '应用并返回导图' }).click()
  await expect(page.locator('.mindmap-svg')).toBeVisible()
  await expect(page.locator('.mindmap-editor')).toContainText('源码新增节点')
})

test('MM-09: 应用内写入触发热刷新（导图面同步）；撤销/重做闭环', async () => {
  await openFromData(MIND_REL)
  await expect(page.locator('.mindmap-editor')).toBeVisible()
  const external = JSON.stringify({ version: 1, title: '外部根', children: [{ title: '外部同步节点' }] }, null, 2) + '\n'
  // 走应用内写入通道（版本仓库广播 AGENT_FILE_CHANGE），等价 AI/用户在其他入口的落盘
  await page.evaluate(async content => {
    const api = (window as unknown as { inkmind: { editor: { writeFile: (data: { filePath: string; content: string }) => Promise<unknown> } } }).inkmind
    await api.editor.writeFile({ filePath: '资料库/导图.mind', content })
  }, external)
  await expect(page.locator('.mindmap-editor')).toContainText('外部同步节点', { timeout: 10_000 })
  // 结构操作 → 撤销恢复 → 重做复原
  await selectNode('外部同步节点')
  await page.locator('.mindmap-editor').press('Tab')
  const editor = page.locator('.mindmap-node-editor')
  await editor.locator('input').fill('撤销用子节点')
  await editor.getByRole('button', { name: '确定' }).click()
  await expect.poll(async () => titles((await readMind(MIND_REL)).children?.[0]?.children), { timeout: 10_000 }).toEqual(['撤销用子节点'])
  // 撤销：先回到「新节点」的建点（加节点与命名是两条历史），再撤到空；重做两次复原
  await page.getByRole('button', { name: '撤销' }).click()
  await expect.poll(async () => titles((await readMind(MIND_REL)).children?.[0]?.children), { timeout: 10_000 }).toEqual(['新节点'])
  await page.getByRole('button', { name: '撤销' }).click()
  await expect.poll(async () => titles((await readMind(MIND_REL)).children?.[0]?.children), { timeout: 10_000 }).toEqual([])
  await page.getByRole('button', { name: '重做' }).click()
  await page.getByRole('button', { name: '重做' }).click()
  await expect.poll(async () => titles((await readMind(MIND_REL)).children?.[0]?.children), { timeout: 10_000 }).toEqual(['撤销用子节点'])
})

test('MM-10: Ctrl+Enter 与右键菜单添加上级——原节点连同子树成为新上级的子节点，同级顺序不变', async () => {
  await openFromData(PARENT_REL)
  await expect(node('子')).toBeVisible()
  await selectNode('子')
  // Ctrl+Enter：给「子」插入新上级并进入就地编辑
  await page.locator('.mindmap-editor').press('Control+Enter')
  const editor = page.locator('.mindmap-node-editor')
  await expect(editor).toBeVisible()
  await editor.locator('input').fill('上级')
  await editor.getByRole('button', { name: '确定' }).click()
  await expect.poll(async () => {
    const doc = await readMind(PARENT_REL)
    return {
      roots: titles(doc.children),
      level2: titles(doc.children?.[0]?.children),
      level3: titles(doc.children?.[0]?.children?.[0]?.children),
    }
  }, { timeout: 10_000 }).toEqual({ roots: ['上级', '旁支'], level2: ['子'], level3: ['孙子'] })
  // 右键菜单入口：给「旁支」加同一个上级动作
  await nodeTitle('旁支').click({ button: 'right' })
  await expect(page.locator('.mindmap-menu')).toBeVisible()
  await page.locator('.mindmap-menu-item').filter({ hasText: '添加上级节点' }).click()
  await expect(editor).toBeVisible()
  await editor.locator('input').fill('旁支上级')
  await editor.getByRole('button', { name: '确定' }).click()
  await expect.poll(async () => titles((await readMind(PARENT_REL)).children), { timeout: 10_000 }).toEqual(['上级', '旁支上级'])
  // 根节点没有上级：菜单项禁用，快捷键不产生新节点
  await nodeTitle('上级根').click({ button: 'right' })
  await expect(page.locator('.mindmap-menu-item').filter({ hasText: '添加上级节点' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await selectNode('上级根')
  await page.locator('.mindmap-editor').press('Control+Enter')
  await expect(page.locator('.mindmap-node-editor')).toBeHidden()
  await expect.poll(async () => titles((await readMind(PARENT_REL)).children), { timeout: 10_000 }).toEqual(['上级', '旁支上级'])
})
