/**
 * 角色关系图（.rel + 角色卡 front matter）e2e 全方位验收：Vue Flow 画布 + JSON 源码双模式。
 *
 * 覆盖矩阵（对齐 CharacterGraphEditor.vue / character-card-format.ts / character-graph-store.ts / graph-layout.ts 全行为面）：
 * - 新建向导：角色设计域两项芯片（角色卡 / 角色关系图）与 {{name}} 骨架注入；其它目录不出现角色域芯片；
 * - 目录树：.rel 走 REL 徽章与关系图图标通道；打开路由进画布而非 CodeMirror；
 * - 投影呈现：登记/未登记/损坏三态、孤儿节点与不连通子图、关系边去重（对称双写同 id）；
 * - 读取报告：损坏 / 悬空引用 / 重复 id 明细；坏卡修复后报告收敛；
 * - 章号游标：默认落在最大已用章号、◀/▶/最新 与输入框切换分段样式；
 * - 连线建关系：取消不落盘、对称类型双写两端、有向类型只写 from 侧、重复关系拒绝；
 * - 详情面板编辑即保存（无保存按钮）：字段落盘 + 卡片元信息行更新；非法锚点内联报错且不落盘；
 *   添加阶段按游标起始；正文只读预览；打开源文件；对 AI 下指令预填；
 * - 边交互：点边聚焦来源卡关系段（游标生效徽标）、边右键删除这条关系（对称双写逐卡删除，带确认）；
 * - 节点右键菜单：打开源文件 / 居中显示 / 登记此卡；
 * - 搜索过滤：未命中降透明、命中计数、Enter 居中首个命中、Esc 清空；
 * - 自动布局：环形/网格/力导向写回已登记卡 layout，未登记卡只对本次会话生效；
 * - 拖拽落点写回 layout；未登记卡单点登记 / 批量登记（正文保留）；
 * - 源码面：合法自动落盘、非法阻断保存、应用并返回画布；
 * - 画布取景保存进 .rel 并在切走重开时恢复；外部写入触发热刷新；
 * - 目录树改名经 EDITOR_TREE_CHANGED 同步画布（报告路径更新）；
 * - Markdown 预览（编辑区与面板）不展示 front matter、只渲染正文；
 * - 空目录图（无角色卡）的空态文案。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeElectronSession, launchElectronSession, setViewport, VIEWPORT, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = '角色关系图验证'
const DIR = '设计/角色设计'
const GRAPH_REL = `${DIR}/角色关系图.rel`
const EMPTY_GRAPH_REL = `${DIR}/空图/空.rel`
const LUCHEN_REL = `${DIR}/陆沉.md`
const SUWAN_REL = `${DIR}/苏晚.md`
const QINSHUANG_REL = `${DIR}/秦霜.md`
const UNREGISTERED_A = `${DIR}/未登记.md`
const UNREGISTERED_B = `${DIR}/未登记乙.md`
const UNREGISTERED_C = `${DIR}/未登记丙.md`
const BAD_CARD_REL = `${DIR}/坏卡.md`
/**
 * 独立夹具根：故意放在 `设计/角色设计` 之外——图文件扫描「所在目录（含子目录）」，
 * 放进主图目录会把夹具卡片并进主图（CG-03 的 10 个节点当场变 22 个）。
 */
const FIXTURE_ROOT = '设计/关系图夹具'
/** 密集图：20 条边、6 张卡，专门验证全部标签常显后的避让 */
const DENSE_DIR = `${FIXTURE_ROOT}/密集关系图`
const DENSE_GRAPH_REL = `${DENSE_DIR}/密集关系图.rel`
/** 大图：卡片铺到 ±3000，适应画布必须能低于 60% 可读下限才装得下 */
const LARGE_DIR = `${FIXTURE_ROOT}/大图`
const LARGE_GRAPH_REL = `${LARGE_DIR}/大图.rel`
/** 跨卡关系：两端各写一条对称关系、id 不同（合并为一条边；删除时两端一起移除） */
const CROSS_DIR = `${FIXTURE_ROOT}/跨卡关系`
const CROSS_GRAPH_REL = `${CROSS_DIR}/跨卡关系.rel`
const CROSS_A_REL = `${CROSS_DIR}/跨卡甲.md`
const CROSS_B_REL = `${CROSS_DIR}/跨卡乙.md`
/** 排除清单：目录内放一份非角色卡的关系梳理笔记，默认会进图，测试把它排除后恢复 */
const EXCLUDE_DIR = `${FIXTURE_ROOT}/排除清单`
const EXCLUDE_GRAPH_REL = `${EXCLUDE_DIR}/排除清单.rel`
const EXCLUDE_NOTE_REL = `${EXCLUDE_DIR}/人物关系网.md`

/** 夹具角色卡：layout + relations（关系项 [id, to, type]，统一 since: 1） */
function fixtureCard(id: string, name: string, x: number, y: number, relations: Array<[string, string, string]>): string {
  const lines = ['---', `id: ${id}`, `name: ${name}`, `layout: { x: ${x}, y: ${y} }`, 'relations:']
  for (const [relationId, to, type] of relations) {
    lines.push(`  - id: ${relationId}`, `    to: ${to}`, '    stages:', '      - since: 1', `        type: ${type}`)
  }
  lines.push('---', `${name}。`, '')
  return lines.join('\n')
}

const LUCHEN_CONTENT = [
  '---',
  'id: lu-chen',
  'name: 陆沉',
  'gender: 男',
  'role: 主角',
  'layout: { x: 200, y: 160 }',
  'relations:',
  '  - id: e-ls',
  '    to: su-wan',
  '    stages:',
  '      - since: 1',
  '        type: 恋人',
  '      - since: 61',
  '        type: 仇人',
  '  - id: e-lq',
  '    to: qin-shuang',
  '    stages:',
  '      - since: 3',
  '        type: 师徒',
  '---',
  '陆沉，主角。',
  '',
].join('\n')

const SUWAN_CONTENT = [
  '---',
  'id: su-wan',
  'name: 苏晚',
  'gender: 女',
  'role: 女主',
  'faction: 天枢阁',
  'relations:',
  '  - id: e-ls',
  '    to: lu-chen',
  '    stages:',
  '      - since: 1',
  '        type: 恋人',
  '      - since: 61',
  '        type: 仇人',
  '---',
  '苏晚。',
  '',
].join('\n')

const QINSHUANG_CONTENT = [
  '---',
  'id: qin-shuang',
  'name: 秦霜',
  'role: 剑修',
  '---',
  '秦霜，北境剑修。',
  '',
].join('\n')

/** 警卡：缺 id 字段（按文件名推定 + 面板告警；登记态仍成立） */
const WARN_CARD_CONTENT = ['---', 'name: 警卡', 'role: 配角', '---', '缺 id 的卡片。', ''].join('\n')
/** 幽灵：指向不存在 id 的悬空引用 */
const GHOST_CARD_CONTENT = [
  '---',
  'id: you-ling',
  'name: 幽灵',
  'relations:',
  '  - id: e-ghost',
  '    to: 无名之辈',
  '    stages:',
  '      - since: 3',
  '        type: 追随',
  '---',
  '幽灵。',
  '',
].join('\n')
/** 重甲 / 重乙：重复 id（同一 id 出现在多张卡） */
const DUP_A_CONTENT = ['---', 'id: dup', 'name: 重甲', '---', '重甲。', ''].join('\n')
const DUP_B_CONTENT = ['---', 'id: dup', 'name: 重乙', '---', '重乙。', ''].join('\n')

let session: ElectronSession
let page: Page
let cwd = ''

test.beforeAll(async () => {
  session = await launchElectronSession('character-graph')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, DIR, '空图'), { recursive: true })
  await writeFile(join(cwd, GRAPH_REL), '{\n  "version": 1\n}\n', 'utf-8')
  await writeFile(join(cwd, EMPTY_GRAPH_REL), '{\n  "version": 1\n}\n', 'utf-8')
  await writeFile(join(cwd, LUCHEN_REL), LUCHEN_CONTENT, 'utf-8')
  await writeFile(join(cwd, SUWAN_REL), SUWAN_CONTENT, 'utf-8')
  await writeFile(join(cwd, QINSHUANG_REL), QINSHUANG_CONTENT, 'utf-8')
  await writeFile(join(cwd, `${DIR}/警卡.md`), WARN_CARD_CONTENT, 'utf-8')
  await writeFile(join(cwd, `${DIR}/幽灵.md`), GHOST_CARD_CONTENT, 'utf-8')
  await writeFile(join(cwd, `${DIR}/重甲.md`), DUP_A_CONTENT, 'utf-8')
  await writeFile(join(cwd, `${DIR}/重乙.md`), DUP_B_CONTENT, 'utf-8')
  await writeFile(join(cwd, UNREGISTERED_A), '尚无元数据的人物小传。', 'utf-8')
  await writeFile(join(cwd, UNREGISTERED_B), '第二篇无元数据的小传。', 'utf-8')
  await writeFile(join(cwd, UNREGISTERED_C), '第三篇无元数据的小传。', 'utf-8')
  await writeFile(join(cwd, BAD_CARD_REL), '---\nid: [\n---\n', 'utf-8')

  // 密集图：20 条边（师徒有向 / 协作表外类型，均不会触发对称合并）
  await mkdir(join(cwd, DENSE_DIR), { recursive: true })
  await writeFile(join(cwd, DENSE_GRAPH_REL), '{\n  "version": 1\n}\n', 'utf-8')
  const denseCards: Array<[string, string, number, number, Array<[string, string, string]>]> = [
    ['d1', '角色一', 0, 0, [['a1', 'd2', '师徒'], ['a2', 'd3', '协作'], ['a3', 'd4', '师徒'], ['a4', 'd5', '协作']]],
    ['d2', '角色二', 320, 0, [['b1', 'd1', '协作'], ['b2', 'd3', '师徒'], ['b3', 'd6', '协作']]],
    ['d3', '角色三', 640, 0, [['c1', 'd1', '师徒'], ['c2', 'd2', '协作'], ['c3', 'd4', '协作'], ['c4', 'd6', '师徒']]],
    ['d4', '角色四', 0, 240, [['e1', 'd1', '协作'], ['e2', 'd3', '师徒'], ['e3', 'd5', '师徒']]],
    ['d5', '角色五', 320, 240, [['f1', 'd1', '师徒'], ['f2', 'd4', '协作'], ['f3', 'd6', '师徒']]],
    ['d6', '角色六', 640, 240, [['g1', 'd2', '师徒'], ['g2', 'd3', '协作'], ['g3', 'd5', '协作']]],
  ]
  for (const [id, name, x, y, relations] of denseCards) {
    await writeFile(join(cwd, DENSE_DIR, `${name}.md`), fixtureCard(id, name, x, y, relations), 'utf-8')
  }

  // 大图：四角铺到 ±3000，适应画布必须低于 60% 才装得下
  await mkdir(join(cwd, LARGE_DIR), { recursive: true })
  await writeFile(join(cwd, LARGE_GRAPH_REL), '{\n  "version": 1\n}\n', 'utf-8')
  const largeCards: Array<[string, string, number, number, Array<[string, string, string]>]> = [
    ['l1', '大图一', 0, 0, [['h1', 'l2', '师徒'], ['h2', 'l3', '师徒'], ['h3', 'l4', '协作']]],
    ['l2', '大图二', 3000, 0, [['i1', 'l3', '协作'], ['i2', 'l4', '师徒']]],
    ['l3', '大图三', 0, 3000, [['j1', 'l4', '师徒']]],
    ['l4', '大图四', 3000, 3000, []],
  ]
  for (const [id, name, x, y, relations] of largeCards) {
    await writeFile(join(cwd, LARGE_DIR, `${name}.md`), fixtureCard(id, name, x, y, relations), 'utf-8')
  }

  // 跨卡关系：两端各写一条「母女」、id 不同 → 显示层合并为一条边
  await mkdir(join(cwd, CROSS_DIR), { recursive: true })
  await writeFile(join(cwd, CROSS_GRAPH_REL), '{\n  "version": 1\n}\n', 'utf-8')
  await writeFile(join(cwd, CROSS_A_REL), fixtureCard('jia', '跨卡甲', 0, 0, [['r-a', 'yi', '母女']]), 'utf-8')
  await writeFile(join(cwd, CROSS_B_REL), fixtureCard('yi', '跨卡乙', 320, 0, [['r-b', 'jia', '母女']]), 'utf-8')

  // 排除清单：两张卡 + 一份不该进图的关系梳理笔记
  await mkdir(join(cwd, EXCLUDE_DIR), { recursive: true })
  await writeFile(join(cwd, EXCLUDE_GRAPH_REL), '{\n  "version": 1\n}\n', 'utf-8')
  await writeFile(join(cwd, `${EXCLUDE_DIR}/排除甲.md`), fixtureCard('ex-jia', '排除甲', 0, 0, [['x1', 'ex-yi', '师徒']]), 'utf-8')
  await writeFile(join(cwd, `${EXCLUDE_DIR}/排除乙.md`), fixtureCard('ex-yi', '排除乙', 320, 0, []), 'utf-8')
  await writeFile(join(cwd, EXCLUDE_NOTE_REL), '人物关系梳理笔记（不是角色卡）。', 'utf-8')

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

// ── 工具 ──

async function readWorkspace(relPath: string): Promise<string> {
  return readFile(join(cwd, relPath), 'utf-8')
}

async function expectFileContains(relPath: string, text: string): Promise<void> {
  await expect.poll(() => readWorkspace(relPath).then(content => content.includes(text)), { timeout: 10_000 }).toBe(true)
}

function countOf(content: string, needle: string): number {
  return content.split(needle).length - 1
}

/** 经分区快捷导航逐级展开，点击目标文件/目录节点 */
async function revealNode(relPath: string): Promise<void> {
  await page.locator('.section-btn').filter({ hasText: '设计' }).click()
  // 从顶层逐级展开目录：先等目录出现再展开，避免「父级折叠 → 直接点孙目录」时定位器长时间等不到元素
  const parts = relPath.split('/')
  for (let i = 1; i < parts.length - 1; i += 1) {
    const dirPath = parts.slice(0, i + 1).join('/')
    const dirNode = page.locator(`.file-tree-node[data-tree-path="${dirPath}"]`)
    await expect(dirNode).toBeVisible()
    if ((await dirNode.getAttribute('aria-expanded')) !== 'true') await dirNode.click()
  }
  await page.locator(`.file-tree-node[data-tree-path="${relPath}"]`).click()
}

async function openGraph(relPath = GRAPH_REL): Promise<void> {
  await revealNode(relPath)
  await expect(page.locator('.cgraph-editor')).toBeVisible()
  // 同目录多张关系图各占一个标签：等标题切到目标文件，避免在上一个图的编辑器上做断言
  await expect(page.locator('.cgraph-title')).toContainText(relPath.slice(relPath.lastIndexOf('/') + 1))
  const collapse = page.locator('.timeline-collapse')
  if ((await collapse.getAttribute('aria-expanded')) === 'true') await collapse.click()
  // 同标签重选不重挂组件：详情面板可能仍开着，先收起避免遮挡画布点击
  if (await page.locator('.cgraph-panel').isVisible().catch(() => false)) await closePanel()
}

async function fitCanvas(): Promise<void> {
  await page.getByRole('button', { name: '适应画布' }).click()
  await page.waitForTimeout(400)
}

/** 画布上全部边标签与角色卡的屏幕矩形重叠统计（1px 容差，抗亚像素与背景 padding） */
async function labelOverlapStats(): Promise<{ labels: number; cards: number; labelHits: number; cardHits: number }> {
  return page.evaluate(() => {
    const rects = [...document.querySelectorAll('.vue-flow__edge-textwrapper')].map(el => {
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    })
    const cards = [...document.querySelectorAll('.cgraph-card')].map(el => {
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    })
    let labelHits = 0
    let cardHits = 0
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]
        const b = rects[j]
        const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
        const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
        if (w > 1 && h > 1) labelHits += 1
      }
      for (const card of cards) {
        const w = Math.min(rects[i].x + rects[i].width, card.x + card.width) - Math.max(rects[i].x, card.x)
        const h = Math.min(rects[i].y + rects[i].height, card.y + card.height) - Math.max(rects[i].y, card.y)
        if (w > 1 && h > 1) cardHits += 1
      }
    }
    return { labels: rects.length, cards: cards.length, labelHits, cardHits }
  })
}

function card(name: string) {
  return page.locator('.cgraph-card').filter({ hasText: name }).first()
}

async function openPanelFor(name: string): Promise<void> {
  // 卡片可能落在视口外或被底栏遮挡：先适应画布把全部节点收进画布视口再点（不再依赖落点运气）
  await fitCanvas()
  // 上一次操作可能已打开详情面板（面板盖住右侧卡片）：先收起再点目标卡
  if (await page.locator('.cgraph-panel').isVisible().catch(() => false)) await closePanel()
  await card(name).click()
  await expect(page.locator('.cgraph-panel')).toBeVisible()
}

async function closePanel(): Promise<void> {
  await page.locator('.cgraph-panel').getByRole('button', { name: '关闭' }).click()
  await expect(page.locator('.cgraph-panel')).toBeHidden()
}

async function dragConnect(fromName: string, toName: string): Promise<void> {
  // 指针拖拽建连偶发落点偏差（节点贴近视口边缘时 pointerup 落在画布外，@connect 不触发）：
  // 有界重试一次，重试前 Esc 收掉残留拖拽预览并重新适应画布
  for (let attempt = 0; attempt < 2; attempt++) {
    await performConnectDrag(fromName, toName)
    const appeared = await page.locator('.cgraph-modal').waitFor({ state: 'visible', timeout: 5_000 })
      .then(() => true)
      .catch(() => false)
    if (appeared) return
    await page.keyboard.press('Escape')
    await fitCanvas()
  }
  await expect(page.locator('.cgraph-modal')).toBeVisible()
}

async function performConnectDrag(fromName: string, toName: string): Promise<void> {
  const fromNode = page.locator('.vue-flow__node').filter({ hasText: fromName }).first()
  const toNode = page.locator('.vue-flow__node').filter({ hasText: toName }).first()
  await fromNode.hover()
  const handle = await fromNode.locator('.vue-flow__handle.source').boundingBox()
  await toNode.hover()
  const targetHandle = await toNode.locator('.vue-flow__handle.target').boundingBox()
  expect(handle).not.toBeNull()
  expect(targetHandle).not.toBeNull()
  const start = { x: handle!.x + handle!.width / 2, y: handle!.y + handle!.height / 2 }
  const end = { x: targetHandle!.x + targetHandle!.width / 2, y: targetHandle!.y + targetHandle!.height / 2 }
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x + 6, start.y + 6, { steps: 2 })
  await page.mouse.move(end.x, end.y, { steps: 10 })
  await page.mouse.up()
}

async function connect(fromName: string, toName: string, type: string): Promise<void> {
  await dragConnect(fromName, toName)
  const modal = page.locator('.cgraph-modal')
  await modal.locator('.cgraph-connect-type').fill(type)
  await modal.getByRole('button', { name: '创建关系' }).click()
  await expect(modal).toBeHidden()
}

/** 边的中点元素（label 包装层可点）；边 id 含后缀时取前缀匹配 */
function edgeOf(relationId: string) {
  return page.locator(`.vue-flow__edge[data-id^="${relationId}"]`).first()
}

async function clickEdge(relationId: string): Promise<void> {
  const edge = edgeOf(relationId)
  await expect(edge).toBeVisible()
  await edge.locator('.vue-flow__edge-textwrapper').first().click()
}

// ── 用例 ──

test('CG-01: 角色设计域新建芯片与角色卡骨架（{{name}} 注入）', async () => {
  await page.locator('.section-btn').filter({ hasText: '设计' }).click()
  await page.locator(`.file-tree-node[data-tree-path="${DIR}"]`).click({ button: 'right' })
  const menu = page.locator('.tree-context-menu')
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  const dialog = page.getByRole('dialog', { name: '新建文件' })
  await expect(dialog).toBeVisible()
  // 角色设计域推荐恰好三项：角色卡 / 思维导图 / 角色关系图（不复用大纲域文案，不给重复的 Markdown 逃生口）
  await expect(dialog.locator('.format-choice-chip')).toHaveCount(3)
  await expect(dialog.locator('.format-choice-chip').first()).toContainText('角色卡')
  await expect(dialog.locator('.format-choice-chip').nth(1)).toContainText('思维导图')
  await expect(dialog.locator('.format-choice-chip').nth(2)).toContainText('角色关系图')
  // 角色卡为默认首项：输入名字直接创建，骨架注入文件名
  await dialog.getByRole('textbox', { name: '文件名' }).fill('秦霜丙')
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(() => readWorkspace(`${DIR}/秦霜丙.md`), { timeout: 10_000 }).toContain('id: "秦霜丙"')
  const created = await readWorkspace(`${DIR}/秦霜丙.md`)
  expect(created).toContain('name: "秦霜丙"')
  expect(created).not.toContain('{{name}}')
  await expect(page.locator('.file-tab').filter({ hasText: '秦霜丙.md' })).toBeVisible()
  // 清理：走编辑器 IPC 删除该文件（避免影响后续用例的节点计数）
  await page.evaluate(async path => {
    const api = (window as unknown as { inkmind: { editor: { deleteEntry: (data: { path: string }) => Promise<unknown> } } }).inkmind
    await api.editor.deleteEntry({ path })
  }, `${DIR}/秦霜丙.md`)
  await expect.poll(() => readWorkspace(`${DIR}/秦霜丙.md`).then(() => true).catch(() => false), { timeout: 10_000 }).toBe(false)

  // 其它目录不出现角色域芯片（资料库 → Markdown + 思维导图）
  await page.locator('.section-btn').filter({ hasText: '资料' }).click()
  await page.locator('.file-tree-node[data-tree-path="资料库"]').click({ button: 'right' })
  await page.locator('.tree-context-menu').getByRole('menuitem', { name: '新建文件' }).click()
  const otherDialog = page.getByRole('dialog', { name: '新建文件' })
  await expect(otherDialog).toBeVisible()
  await expect(otherDialog.locator('.format-choice-chip')).toHaveCount(2)
  await expect(otherDialog.locator('.format-choice-chip').first()).toContainText('Markdown')
  await expect(otherDialog.locator('.format-choice-chip').nth(1)).toContainText('思维导图')
  await otherDialog.getByRole('button', { name: '取消' }).click()
  await expect(otherDialog).toBeHidden()
})

test('CG-02: 目录树 REL 徽章与画布打开路由', async () => {
  await openGraph()
  await expect(page.locator(`.file-tree-node[data-tree-path="${GRAPH_REL}"] .ink-doc-badge`)).toHaveText('REL')
  await expect(page.locator('.file-tab.active')).toContainText('角色关系图.rel')
  // 角色卡性别色点：同一目录下男/女两卡都有色点，颜色不同（颜色即数据）
  const maleDot = page.locator(`.file-tree-node[data-tree-path="${LUCHEN_REL}"] .file-tree-gender`)
  const femaleDot = page.locator(`.file-tree-node[data-tree-path="${SUWAN_REL}"] .file-tree-gender`)
  await expect(maleDot).toHaveAttribute('title', '性别：男')
  await expect(femaleDot).toHaveAttribute('title', '性别：女')
  const colors = await Promise.all([maleDot, femaleDot].map(dot => dot.evaluate(el => getComputedStyle(el).backgroundColor)))
  expect(colors[0]).not.toBe(colors[1])
})

test('CG-03: 投影呈现（登记/未登记/损坏三态、孤儿节点、边去重）与读取报告', async () => {
  await openGraph()
  // 节点：陆沉/苏晚/秦霜/警卡/幽灵/重甲/重乙/未登记×3 共 10；坏卡不进节点集
  await expect.poll(() => page.locator('.cgraph-card').count(), { timeout: 10_000 }).toBe(10)
  await expect(card('陆沉')).toBeVisible()
  // 边：e-ls 对称双写同 id 去重后只剩一条 + e-lq（有向）；幽灵的悬空引用不渲染
  await expect(page.locator('.vue-flow__edge')).toHaveCount(2)
  await expect(page.locator('.cgraph-card-badge')).toHaveCount(3)
  // 走线形态：正交折线（smoothstep）而非贝塞尔——交叉时读作「两条线各自分层走」
  // （贝塞尔路径含三次曲线命令 C；smoothstep 只用直线 L 与圆角弧 Q/A）
  const edgePaths = await page.locator('.vue-flow__edge-path').evaluateAll(nodes => nodes.map(node => node.getAttribute('d') ?? ''))
  expect(edgePaths.length).toBeGreaterThan(0)
  for (const d of edgePaths) {
    expect(d, `边路径应为正交折线，实际：${d}`).not.toMatch(/[Cc]/)
    expect(d).toMatch(/[Ll]/)
  }
  // 验收截图：连线走线与徽章/报告同屏（交叉可读性以画面为准）
  const shots = join(dirname(fileURLToPath(import.meta.url)), 'artifacts', 'theme-acceptance')
  await mkdir(shots, { recursive: true })
  await page.locator('.cgraph-editor').screenshot({ path: join(shots, 'CG-03-edges-orthogonal.png') })
  test.info().annotations.push({ type: 'screenshot', description: join(shots, 'CG-03-edges-orthogonal.png') })

  // 读取报告：损坏 1 · 悬空 1 · 重复 id 1
  const report = page.locator('.cgraph-report')
  await expect(report).toBeVisible()
  await expect(report.locator('summary')).toContainText('损坏 1')
  await expect(report.locator('summary')).toContainText('悬空 1')
  await expect(report.locator('summary')).toContainText('重复 id 1')
  await report.locator('summary').click()
  await expect(report).toContainText(`损坏：${BAD_CARD_REL}`)
  await expect(report).toContainText('悬空引用')
  await expect(report).toContainText('无名之辈')
  await expect(report).toContainText('重复 id「dup」')
  await expect(report).toContainText('重甲.md')
  await expect(report).toContainText('重乙.md')

  // 缺 id 卡片：登记态成立 + 面板告警与正文预览可见（name 保留、摘要上卡）
  await openPanelFor('警卡')
  await expect(page.locator('.cgraph-panel-warn')).toContainText('id 缺失')
  await expect(page.locator('.cgraph-panel')).toContainText('警卡')
  await expect(page.locator('.cgraph-panel-text-body')).toContainText('缺 id 的卡片。')
  await closePanel()
  await expect(card('警卡')).toContainText('缺 id 的卡片。')
})

test('CG-04: 章号游标——默认最大章号、◀/▶/最新 与分期切换边阶段', async () => {
  await openGraph()
  const cursor = page.locator('.cgraph-cursor-chapter-input')
  await expect(cursor).toHaveValue('61')
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '仇人' })).toBeVisible()
  await cursor.fill('1')
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '恋人' })).toBeVisible()
  // ◀/▶ 步进与「最新」复位：已在第一章时「上一章」禁用（不再可点却原地不动）
  await expect(page.locator('.cgraph-cursor-prev')).toBeDisabled()
  await expect(page.locator('.cgraph-cursor-prev')).toHaveAttribute('title', '已经是第一章')
  await page.locator('.cgraph-cursor-next').click()
  await expect(cursor).toHaveValue('2')
  await page.locator('.cgraph-cursor-latest').click()
  await expect(cursor).toHaveValue('61')
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '仇人' })).toBeVisible()
  // 游标 3 章：e-lq 的师徒进入生效（有向边标签）
  await cursor.fill('3')
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '师徒' })).toBeVisible()
})

test('CG-05: AI 完善角色文档按钮预填对话', async () => {
  await openGraph()
  await expect(page.getByRole('button', { name: '登记未登记卡（3）' })).toBeVisible()
  await page.getByRole('button', { name: 'AI 完善角色文档' }).click()
  const textarea = page.locator('.workspace-panel .chat-input textarea')
  await expect(textarea).toHaveValue(/元数据块/)
  await expect(textarea).toHaveValue(/未登记乙\.md/)
})

test('CG-06: 连线建关系——取消不落盘、对称双写、有向单写、重复拒绝', async () => {
  await openGraph()
  await fitCanvas()

  // 取消：只弹类型对话框，不落盘
  const before = await readWorkspace(LUCHEN_REL)
  await dragConnect('陆沉', '苏晚')
  await page.locator('.cgraph-modal').getByRole('button', { name: '取消' }).click()
  await expect(page.locator('.cgraph-modal')).toBeHidden()
  await page.waitForTimeout(500)
  expect(await readWorkspace(LUCHEN_REL)).toBe(before)

  // 对称类型（挚友）：秦霜 ↔ 苏晚 双写
  await connect('秦霜', '苏晚', '挚友')
  await expectFileContains(QINSHUANG_REL, '挚友')
  await expectFileContains(SUWAN_REL, '挚友')

  // 有向类型（同窗）：陆沉 → 秦霜 只写 from 侧
  await connect('陆沉', '秦霜', '同窗')
  await expectFileContains(LUCHEN_REL, '同窗')
  await page.waitForTimeout(600)
  expect(await readWorkspace(QINSHUANG_REL)).not.toContain('同窗')
  expect(countOf(await readWorkspace(LUCHEN_REL), '同窗')).toBe(1)

  // 重复关系（同源同目标同类型）拒绝：警示且不落盘；对话框保留供改类型
  await dragConnect('陆沉', '秦霜')
  await page.locator('.cgraph-modal').locator('.cgraph-connect-type').fill('同窗')
  await page.locator('.cgraph-modal').getByRole('button', { name: '创建关系' }).click()
  await expect(page.locator('.n-message').filter({ hasText: '该关系已存在' })).toBeVisible()
  await expect(page.locator('.cgraph-modal')).toBeVisible()
  await page.locator('.cgraph-modal').getByRole('button', { name: '取消' }).click()
  await expect(page.locator('.cgraph-modal')).toBeHidden()
  await page.waitForTimeout(400)
  expect(countOf(await readWorkspace(LUCHEN_REL), '同窗')).toBe(1)

  // 画布边：e-ls + e-lq + 挚友 + 同窗 = 4（重复尝试不新增）
  await expect(page.locator('.vue-flow__edge')).toHaveCount(4)
})

test('CG-07: 面板编辑即保存（无保存按钮）、卡片元信息更新、打开源文件', async () => {
  await openGraph()
  await fitCanvas()
  await openPanelFor('秦霜')
  const panel = page.locator('.cgraph-panel')
  await expect(panel.getByRole('button', { name: '保存改动' })).toHaveCount(0)
  await panel.locator('.cgraph-field', { hasText: '名称' }).locator('input').fill('秦霜儿')
  await panel.locator('.cgraph-field', { hasText: '性别' }).locator('select').selectOption('女')
  await panel.locator('.cgraph-field', { hasText: '定位' }).locator('input').fill('剑修')
  await panel.locator('.cgraph-field', { hasText: '阵营' }).locator('input').fill('北境')
  await panel.locator('.cgraph-field', { hasText: '别名' }).locator('input').fill('小霜，霜儿')
  await panel.locator('.cgraph-field', { hasText: '标签' }).locator('input').fill('配角')
  await expectFileContains(QINSHUANG_REL, 'role: 剑修')
  await expectFileContains(QINSHUANG_REL, 'name: 秦霜儿')
  await expectFileContains(QINSHUANG_REL, 'gender: 女')
  await expectFileContains(QINSHUANG_REL, 'aliases: [小霜, 霜儿]')
  const saved = await readWorkspace(QINSHUANG_REL)
  expect(saved).toContain('name: 秦霜儿')
  expect(saved).toContain('gender: 女')
  expect(saved).toContain('faction: 北境')
  expect(saved).toContain('aliases: [小霜, 霜儿]')
  expect(saved).toContain('tags: [配角]')
  // 卡片元信息行取 role · faction
  await expect(card('秦霜儿')).toContainText('剑修 · 北境')

  // 对 AI 下指令：预填当前角色
  await panel.getByRole('button', { name: '对 AI 下指令' }).click()
  await expect(page.locator('.workspace-panel .chat-input textarea')).toHaveValue(/修改角色/)

  // 打开源文件：跳转 md 标签；回图后重挂载恢复（节点数不变、游标回默认）
  await panel.getByRole('button', { name: '打开源文件' }).click()
  await expect(page.locator('.file-tab.active')).toContainText('秦霜.md')
  await openGraph()
  await expect.poll(() => page.locator('.cgraph-card').count(), { timeout: 10_000 }).toBe(10)
  await expect(page.locator('.cgraph-cursor-chapter-input')).toHaveValue('61')
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '仇人' })).toBeVisible()
})

test('CG-08: 分期编辑——非法锚点内联报错不落盘、添加阶段按游标起始落盘', async () => {
  await openGraph()
  await fitCanvas()
  // 初始游标即最大章号，「最新」在终点是禁用态；直接写值把游标钉到 61（不依赖上一个用例的残留）
  await page.locator('.cgraph-cursor-chapter-input').fill('61')
  await openPanelFor('秦霜儿')
  const panel = page.locator('.cgraph-panel')
  const before = await readWorkspace(QINSHUANG_REL)

  // 非法锚点：报错且不落盘
  const firstStage = panel.locator('.cgraph-stage').first()
  await firstStage.locator('.cgraph-stage-since').fill('零点')
  await expect(panel.locator('.cgraph-panel-error')).toContainText('起始章号无效')
  await page.waitForTimeout(600)
  expect(await readWorkspace(QINSHUANG_REL)).toBe(before)

  // 修复 + 「添加阶段」自动以游标起始章填充（当前游标 61）
  await firstStage.locator('.cgraph-stage-since').fill('')
  await expect(panel.locator('.cgraph-panel-error')).toBeHidden()
  await panel.getByRole('button', { name: '添加阶段' }).click()
  const secondStage = panel.locator('.cgraph-stage').nth(1)
  await expect(secondStage.locator('.cgraph-stage-since')).toHaveValue('61')
  await secondStage.locator('.cgraph-stage-type').fill('断交')
  await expectFileContains(QINSHUANG_REL, '断交')
  const saved = await readWorkspace(QINSHUANG_REL)
  expect(saved).toContain('since: 61')
  expect(saved.indexOf('挚友')).toBeLessThan(saved.indexOf('断交'))
  await closePanel()
})

test('CG-09: 边点选聚焦来源卡关系段（游标生效徽标）与边右键删除（对称双写逐卡删除）', async () => {
  await openGraph()
  await fitCanvas()
  // 游标 61：e-ls 生效段为「仇人」；点边 → 打开陆沉面板并聚焦该关系
  await page.locator('.cgraph-cursor-chapter-input').fill('61')
  await clickEdge('e-ls')
  const panel = page.locator('.cgraph-panel')
  await expect(panel).toBeVisible()
  await expect(panel.locator('.cgraph-panel-title')).toHaveText('陆沉')
  const relation = panel.locator('.cgraph-relation[data-relation-id="e-ls"]')
  await expect(relation).toHaveClass(/is-focused/)
  await expect(relation.locator('.cgraph-relation-active')).toContainText('仇人')
  // 点边 = 只看这一条连线；不得把来源卡的全部关系一起摊开
  await expect(panel.locator('.cgraph-relation')).toHaveCount(1)
  await panel.getByRole('button', { name: '显示全部关系' }).click()
  await expect(panel.locator('.cgraph-relation')).not.toHaveCount(1)
  // 边右键 → 删除这条关系：应用内确认后两端记录一并删除
  // 先关详情面板：面板以绝对定位覆盖画布右缘（Vue Flow 画布不感知其宽度），边标签可能正落在其下
  await closePanel()
  await edgeOf('e-ls').locator('.vue-flow__edge-textwrapper').first().click({ button: 'right' })
  await page.locator('.cgraph-menu-item').filter({ hasText: '删除这条关系' }).click()
  const removeDialog = page.locator('.n-dialog').filter({ hasText: '删除关系' })
  await expect(removeDialog).toBeVisible()
  await removeDialog.getByRole('button', { name: '删除' }).click()
  await expect(removeDialog).toBeHidden()
  await expect.poll(async () => (await readWorkspace(LUCHEN_REL)).includes('e-ls'), { timeout: 10_000 }).toBe(false)
  await expect.poll(async () => (await readWorkspace(SUWAN_REL)).includes('e-ls'), { timeout: 10_000 }).toBe(false)
  await expect(page.locator('.vue-flow__edge[data-id^="e-ls"]')).toHaveCount(0)
  // 边数：e-lq + 挚友 + 同窗 = 3
  await expect(page.locator('.vue-flow__edge')).toHaveCount(3)
})

test('CG-10: 节点右键菜单——打开源文件 / 居中显示 / 登记此卡', async () => {
  await openGraph()
  await fitCanvas()
  const node = page.locator('.vue-flow__node').filter({ hasText: '秦霜儿' }).first()
  await node.click({ button: 'right' })
  const menu = page.locator('.cgraph-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '居中显示' }).click()
  await page.waitForTimeout(400)
  // 打开源文件
  await node.click({ button: 'right' })
  await menu.getByRole('menuitem', { name: '打开源文件' }).click()
  await expect(page.locator('.file-tab.active')).toContainText('秦霜.md')
  // 登记此卡：未登记丙
  await openGraph()
  await fitCanvas()
  const unregistered = page.locator('.vue-flow__node').filter({ hasText: '未登记丙' }).first()
  await unregistered.click({ button: 'right' })
  await menu.getByRole('menuitem', { name: '登记此卡' }).click()
  await expectFileContains(UNREGISTERED_C, 'id: 未登记丙')
  await expect(page.getByRole('button', { name: '登记未登记卡（2）' })).toBeVisible()
})

test('CG-11: 搜索过滤——未命中降透明、命中计数、Enter 居中、Esc 清空', async () => {
  await openGraph()
  await fitCanvas()
  const search = page.locator('.cgraph-search')
  await search.fill('秦霜')
  await expect(page.locator('.cgraph-search-hint')).toHaveText('1 / 10')
  await expect(page.locator('.vue-flow__node.is-match')).toHaveCount(1)
  await expect(page.locator('.vue-flow__node.is-dimmed')).toHaveCount(9)
  await expect(page.locator('.vue-flow__edge.is-dimmed')).toHaveCount(3)
  await search.press('Enter')
  await page.waitForTimeout(400)
  await expect(card('秦霜儿')).toBeVisible()
  await search.press('Escape')
  await expect(search).toHaveValue('')
  await expect(page.locator('.vue-flow__node.is-dimmed')).toHaveCount(0)
})

test('CG-12: 自动布局（力导向）写回已登记卡 layout；三种布局都可运行', async () => {
  await openGraph()
  await fitCanvas()
  await page.locator('.cgraph-card').filter({ hasText: '苏晚' }).first().click()
  const panel = page.locator('.cgraph-panel')
  const nameField = panel.locator('.cgraph-field', { hasText: '名称' })
  await expect(nameField.locator('input')).toBeVisible()
  const beforeLayout = await readWorkspace(SUWAN_REL)
  expect(beforeLayout).not.toContain('layout:')
  await page.locator('.cgraph-layout-trigger').click()
  const layoutPanel = page.locator('.cgraph-layout-panel')
  await expect(layoutPanel).toBeVisible()
  await layoutPanel.getByRole('button', { name: '力导向布局（按关系聚拢）' }).click()
  await expect.poll(() => readWorkspace(SUWAN_REL).then(content => content.includes('layout:')), { timeout: 15_000 }).toBe(true)
  await expect(page.locator('.n-message').filter({ hasText: '已布局' })).toBeVisible()
  // 环形/网格：再跑一次环形，坐标仍可写回（幂等路径）
  await page.locator('.cgraph-layout-trigger').click()
  await layoutPanel.getByRole('button', { name: '环形布局' }).click()
  await expect.poll(async () => {
    const content = await readWorkspace(SUWAN_REL)
    return /layout: \{ x: -?\d+, y: -?\d+ \}/.test(content)
  }, { timeout: 15_000 }).toBe(true)

  // 交叉减少的端到端证据：圆周上同一关系簇必须连续——否则长弦从圆心横穿、与其它边交叉。
  // 定位口径 = 磁盘 layout（已登记卡才落盘；未登记卡只有会话内坐标，不参与判定）。
  const located = new Map<string, { x: number; y: number }>()
  for (const fileName of await readdir(join(cwd, DIR))) {
    if (!fileName.endsWith('.md')) continue
    const content = await readFile(join(cwd, DIR, fileName), 'utf-8')
    const match = content.match(/layout: \{ x: (-?\d+), y: (-?\d+) \}/)
    if (match) located.set(fileName, { x: Number(match[1]), y: Number(match[2]) })
  }
  // 环形布局以画布原点为圆心 → 角度序即圆周序
  const circular = [...located.entries()]
    .sort((a, b) => Math.atan2(a[1].y, a[1].x) - Math.atan2(b[1].y, b[1].x))
    .map(([fileName]) => fileName)
  const slots = ['陆沉.md', '苏晚.md', '秦霜.md'].map(name => circular.indexOf(name)).sort((a, b) => a - b)
  expect(slots[0], `关系簇三卡应已落盘坐标，实际圆周序：${circular.join(' → ')}`).toBeGreaterThanOrEqual(0)
  expect(slots[2] - slots[0], `关系簇三卡应在圆周上连续（邻接排序生效），实际圆周序：${circular.join(' → ')}`).toBe(2)

  // 验收截图：邻接排序后的环形布局（连线不再穿越圆心）——先收起详情面板，露出完整画布
  if (await page.locator('.cgraph-panel').isVisible().catch(() => false)) await closePanel()
  await fitCanvas()
  const ringShots = join(dirname(fileURLToPath(import.meta.url)), 'artifacts', 'theme-acceptance')
  await mkdir(ringShots, { recursive: true })
  await page.locator('.cgraph-canvas-wrap').screenshot({ path: join(ringShots, 'CG-12-ring-adjacency.png') })
  test.info().annotations.push({ type: 'screenshot', description: join(ringShots, 'CG-12-ring-adjacency.png') })
})

test('CG-13: 拖拽节点写回卡片 layout', async () => {
  await openGraph()
  await fitCanvas()
  const node = page.locator('.vue-flow__node').filter({ hasText: '秦霜儿' }).first()
  const box = await node.boundingBox()
  expect(box).not.toBeNull()
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
  await page.mouse.down()
  await page.mouse.move(box!.x + box!.width / 2 + 120, box!.y + box!.height / 2 + 60, { steps: 10 })
  await page.mouse.up()
  await expectFileContains(QINSHUANG_REL, 'layout:')
})

test('CG-14: 批量登记未登记卡（按钮随之消失、正文保留）', async () => {
  await openGraph()
  await page.getByRole('button', { name: '登记未登记卡（2）' }).click()
  await expectFileContains(UNREGISTERED_A, 'id: 未登记')
  await expectFileContains(UNREGISTERED_B, 'id: 未登记乙')
  expect(await readWorkspace(UNREGISTERED_A)).toContain('尚无元数据的人物小传。')
  await expect(page.locator('.cgraph-card-badge')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /登记未登记卡/ })).toHaveCount(0)
})

test('CG-15: 源码面直编（合法自动落盘、非法阻断保存）', async () => {
  await openGraph()
  await page.getByRole('button', { name: '源码' }).click()
  await expect(page.locator('.json-source-pane')).toBeVisible()
  await expect(page.locator('.json-source-editor .cm-content')).toContainText('"version": 1')
  const next = '{\n  "version": 1,\n  "view": {\n    "x": 0,\n    "y": 0,\n    "zoom": 1\n  }\n}\n'
  await page.locator('.json-source-editor .cm-content').click()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(next)
  await expectFileContains(GRAPH_REL, '"zoom": 1')
  // 源码面的「保存」与顶部保存同口径：手动保存必须有可见回执
  await page.locator('.json-source-foot').getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.locator('.cgraph-save-state')).toContainText('已保存')

  const before = await readWorkspace(GRAPH_REL)
  // 上一步点了源码面「保存」，焦点已离开 CodeMirror：重新点回编辑器再全选输入
  await page.locator('.json-source-editor .cm-content').click()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('{ 坏掉的 JSON')
  await expect(page.locator('.json-source-notice')).toBeVisible()
  await expect(page.locator('.json-source-foot').getByRole('button', { name: '保存' })).toBeDisabled()
  await page.waitForTimeout(600)
  expect(await readWorkspace(GRAPH_REL)).toBe(before)
  await page.getByRole('button', { name: '放弃草稿' }).click()
  await expect(page.locator('.json-source-notice')).toBeHidden()
  await page.getByRole('button', { name: '应用并返回画布' }).click()
  await expect(card('陆沉')).toBeVisible()
})

test('CG-16: 画布取景保存进 .rel 并在切走重开时恢复', async () => {
  await openGraph()
  await page.getByRole('button', { name: '实际大小' }).click()
  await page.waitForTimeout(300)
  await page.locator('.cgraph-header').getByRole('button', { name: '保存' }).click()
  await expectFileContains(GRAPH_REL, '"zoom": 1')

  // 切到别的文件再回图：取景按 .rel 恢复（100%），不重新取景
  await revealNode(LUCHEN_REL)
  await expect(page.locator('.cgraph-editor')).toBeHidden()
  await openGraph()
  await expect(page.locator('.cgraph-zoom-level')).toHaveText('100%')
})

test('CG-17: 外部写入触发热刷新（卡片改名上画布）', async () => {
  await openGraph()
  const original = await readWorkspace(LUCHEN_REL)
  const updated = original.replace('name: 陆沉', 'name: 陆沉（改）')
  await page.evaluate(async content => {
    const api = (window as unknown as { inkmind: { editor: { writeFile: (data: { filePath: string; content: string }) => Promise<unknown> } } }).inkmind
    await api.editor.writeFile({ filePath: '设计/角色设计/陆沉.md', content })
  }, updated)
  await expect.poll(() => card('陆沉（改）').count(), { timeout: 10_000 }).toBeGreaterThan(0)
  await expect(card('陆沉（改）')).toBeVisible()
  // 还原
  await page.evaluate(async content => {
    const api = (window as unknown as { inkmind: { editor: { writeFile: (data: { filePath: string; content: string }) => Promise<unknown> } } }).inkmind
    await api.editor.writeFile({ filePath: '设计/角色设计/陆沉.md', content })
  }, original)
  await expect(card('陆沉')).toBeVisible()
})

test('CG-18: 坏卡修复后进节点集，报告收敛', async () => {
  await openGraph()
  await expect(page.locator('.cgraph-report summary')).toContainText('损坏 1')
  await page.evaluate(async content => {
    const api = (window as unknown as { inkmind: { editor: { writeFile: (data: { filePath: string; content: string }) => Promise<unknown> } } }).inkmind
    await api.editor.writeFile({ filePath: '设计/角色设计/坏卡.md', content })
  }, ['---', 'id: xiu-hao', 'name: 修好', '---', '已修复。', ''].join('\n'))
  await expect.poll(() => card('修好').count(), { timeout: 10_000 }).toBeGreaterThan(0)
  const report = page.locator('.cgraph-report')
  await expect(report.locator('summary')).not.toContainText('损坏')
  await expect(report.locator('summary')).toContainText('悬空 1')
})

test('CG-19: 空目录图（参考目录内无角色卡）的空态文案', async () => {
  await openGraph(EMPTY_GRAPH_REL)
  await expect(page.locator('.cgraph-empty')).toBeVisible()
  await expect(page.locator('.cgraph-empty')).toContainText('此目录暂无角色卡')
  await expect(page.locator('.cgraph-card')).toHaveCount(0)
  // 回到主图仍可正常渲染
  await openGraph()
  await expect.poll(() => page.locator('.cgraph-card').count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(11)
})

test('CG-20: 目录树改名经 onTreeChanged 同步画布（报告路径更新）', async () => {
  await openGraph()
  const report = page.locator('.cgraph-report')
  await expect(report).toBeVisible()
  if (!(await report.locator('ul').isVisible().catch(() => false))) await report.locator('summary').click()
  await expect(report).toContainText('重甲.md')

  await page.locator('.section-btn').filter({ hasText: '设计' }).click()
  const renameSource = page.locator(`.file-tree-node[data-tree-path="${DIR}/重甲.md"]`)
  // 先把目标滚入视口并等两帧：避免右键菜单展开后迟到的 scroll 事件触发菜单关闭（scroll 捕获收口）
  await renameSource.scrollIntoViewIfNeeded()
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await renameSource.click({ button: 'right' })
  await page.locator('.tree-context-menu').getByRole('menuitem', { name: '重命名' }).click()
  const dialog = page.locator('[role="dialog"]').filter({ hasText: '重命名' })
  await expect(dialog).toBeVisible()
  await dialog.locator('input').fill('重甲改.md')
  await dialog.getByRole('button', { name: '确认' }).click()
  await expect(dialog).toBeHidden()

  // 画布同步重读：重复 id 报告中的路径更新为新文件名
  await expect.poll(async () => {
    if (!(await report.locator('ul').isVisible().catch(() => false))) return false
    return (await report.innerText()).includes('重甲改.md')
  }, { timeout: 10_000 }).toBe(true)
})

test('CG-21: 角色卡 Markdown 预览不展示 front matter（编辑区与面板同口径）', async () => {
  await revealNode(LUCHEN_REL)
  await expect(page.locator('.file-tab.active')).toContainText('陆沉.md')
  await page.locator('.view-switch').getByRole('button', { name: '预览' }).click()
  const preview = page.locator('.markdown-preview')
  await expect(preview).toBeVisible()
  await expect(preview).toContainText('陆沉，主角。')
  await expect(preview).not.toContainText('id: lu-chen')
  await expect(preview).not.toContainText('relations:')

  // 面板正文预览同口径（只渲染正文，元数据块不进画布）
  await openGraph()
  // CG-16 保存的取景（zoom 1）会被恢复且不再自动取景：先适应画布，避免卡片落在可视区外
  // （off-screen 卡片的点击点会落到右侧面板上，Playwright 报「指针事件被拦截」）
  await fitCanvas()
  await openPanelFor('陆沉')
  await expect(page.locator('.cgraph-panel-text-body')).toContainText('陆沉，主角。')
  await expect(page.locator('.cgraph-panel-text-body')).not.toContainText('id: lu-chen')
  await closePanel()
})

test('CG-22: 画布键盘——Esc 关详情、0 复位缩放、Shift+F 适应画布（与工具栏按钮等价）', async () => {
  await openGraph()
  await fitCanvas()

  // 先放大脱离 100%（键盘复位有可观测差异）
  await page.getByRole('button', { name: '放大' }).click()
  await page.getByRole('button', { name: '放大' }).click()
  await expect(page.locator('.cgraph-zoom-level')).not.toHaveText('100%')

  // 0 = 实际大小（与「100%」按钮同口径）：焦点落回画布（键盘处理跳过输入类目标）。
  // 点标题栏空白而不是画布角落——标签避让后边标签可能出现在画布任意位置，点到标签会选中边并打开详情。
  await page.locator('.cgraph-header').click({ position: { x: 4, y: 4 } })
  await page.keyboard.press('0')
  await expect(page.locator('.cgraph-zoom-level')).toHaveText('100%', { timeout: 5_000 })

  // Shift+F = 适应画布：缩放读数必须真的变化（此前只断言「不是空串」，快捷键失效也不会报红）
  await page.getByRole('button', { name: '放大' }).click()
  await expect(page.locator('.cgraph-zoom-level')).not.toHaveText('100%')
  const beforeFit = await page.locator('.cgraph-zoom-level').innerText()
  await page.keyboard.press('Shift+F')
  await expect.poll(async () => page.locator('.cgraph-zoom-level').innerText(), { timeout: 5_000 }).not.toBe(beforeFit)

  // Esc = 关闭角色卡详情（与面板「关闭」按钮同口径）
  await openPanelFor('陆沉')
  await page.keyboard.press('Escape')
  await expect(page.locator('.cgraph-panel')).toBeHidden({ timeout: 5_000 })
})

test('CG-23: 头部控件齐全可用——缩放/游标/布局面板锚点与 Esc/保存回执/空图禁用态', async () => {
  await openGraph()
  await fitCanvas()
  // 1280×720（应用最小窗口）：头部必然换行，专门钉「布局面板写死 top:44px 压到第二行控件」的回归
  try {
    await setViewport(session.app, page, { width: 1280, height: 720 }, { exact: true })
    const zoom = page.locator('.cgraph-zoom-level')
    const cursor = page.locator('.cgraph-cursor-chapter-input')

    // 缩放三键：放大 / 实际大小 / 适应（适应必须真的改变读数，不是「点了没反应」）
    await page.getByRole('button', { name: '放大' }).click()
    await expect(zoom).not.toHaveText('100%')
    await page.getByRole('button', { name: '实际大小' }).click()
    await expect(zoom).toHaveText('100%')
    await page.getByRole('button', { name: '适应画布' }).click()
    await expect.poll(async () => zoom.innerText(), { timeout: 5_000 }).not.toBe('100%')

    // 游标：初始落在最大已用章号，上一章 / 最新都能改值
    await expect(cursor).toHaveValue('61')
    await page.locator('.cgraph-cursor-prev').click()
    await expect(cursor).toHaveValue('60')
    await page.locator('.cgraph-cursor-latest').click()
    await expect(cursor).toHaveValue('61')

    // 布局面板锚定在头部底边（窄窗口换行后也不压在控件上），Esc 关闭（一次一键只退一层）
    await page.locator('.cgraph-layout-trigger').click()
    const panel = page.locator('.cgraph-layout-panel')
    await expect(panel).toBeVisible()
    const headerBox = await page.locator('.cgraph-header').boundingBox()
    const panelBox = await panel.boundingBox()
    expect(headerBox).not.toBeNull()
    expect(panelBox).not.toBeNull()
    expect(panelBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height - 1)
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()

    // 面板内按钮可点（重新打开后不被头部遮挡）
    await page.locator('.cgraph-layout-trigger').click()
    await panel.getByRole('button', { name: '网格布局' }).click()
    await expect(page.locator('.n-message').filter({ hasText: '已布局' })).toBeVisible({ timeout: 15_000 })

    // 手动保存必须有可见回执（历史上写盘成功但界面毫无反应）
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.locator('.cgraph-save-state')).toContainText('已保存')

    // 空图（无卡、无章节）：游标范围 1..1，三枚按钮与输入框都禁用并给出原因，而不是假装能点
    await openGraph(EMPTY_GRAPH_REL)
    await expect(page.locator('.cgraph-cursor-prev')).toBeDisabled()
    await expect(page.locator('.cgraph-cursor-next')).toBeDisabled()
    await expect(page.locator('.cgraph-cursor-latest')).toBeDisabled()
    await expect(page.locator('.cgraph-cursor-chapter-input')).toBeDisabled()
    await expect(page.locator('.cgraph-cursor-chapter-input')).toHaveValue('1')
    await expect(page.locator('.cgraph-cursor-prev')).toHaveAttribute('title', /暂无可切换的章号/)
    await expect(page.locator('.cgraph-cursor-latest')).toHaveAttribute('title', /暂无可切换的章号/)
  } finally {
    await setViewport(session.app, page, VIEWPORT)
  }
})

test('CG-24: 密集关系图——全部关系标签常显，标签之间/标签与卡片之间零重叠', async () => {
  await openGraph(DENSE_GRAPH_REL)
  await fitCanvas()
  // 6 张卡、20 条边（师徒有向 + 协作表外类型，均不触发对称合并）
  await expect(page.locator('.vue-flow__edge')).toHaveCount(20)
  await expect(page.locator('.vue-flow__edge-text')).toHaveCount(20)

  const stats = await labelOverlapStats()
  expect(stats.labels).toBe(20)
  expect(stats.cards).toBe(6)
  expect(stats.labelHits).toBe(0)
  expect(stats.cardHits).toBe(0)
  // 偏移较大的标签会画虚线牵引回边中点（不是把标签硬塞在边上）
  expect(await page.locator('.cgraph-label-leader').count()).toBeGreaterThan(0)
})

test('CG-25: 适应画布——大图允许低于 60% 可读下限，全部卡片进入视口', async () => {
  await openGraph(LARGE_GRAPH_REL)
  await page.getByRole('button', { name: '适应画布' }).click()
  await page.waitForTimeout(800)

  const percent = Number((await page.locator('.cgraph-zoom-level').innerText()).replace('%', '').trim())
  // 旧实现会钳在 60% 并居中到空白处：四角卡片全部在视口外
  expect(percent).toBeLessThan(60)
  expect(percent).toBeGreaterThanOrEqual(20)
  const inside = await page.evaluate(() => {
    const canvas = document.querySelector('.cgraph-canvas-wrap')?.getBoundingClientRect()
    if (!canvas) return -1
    return [...document.querySelectorAll('.cgraph-card')].filter(el => {
      const r = el.getBoundingClientRect()
      return r.x + r.width > canvas.x && r.x < canvas.x + canvas.width &&
        r.y + r.height > canvas.y && r.y < canvas.y + canvas.height
    }).length
  })
  expect(inside).toBe(4)
  // 已低于手动可读下限：「缩小」禁用（不能继续缩小），「放大」可用
  await expect(page.getByRole('button', { name: '缩小' })).toBeDisabled()
  await expect(page.getByRole('button', { name: '放大' })).toBeEnabled()
})

test('CG-26: 跨 id 对称关系——只画一条边；删除时两端副本一起移除', async () => {
  await openGraph(CROSS_GRAPH_REL)
  // 两端各写一条「母女」、id 不同：显示层按分期签名合并为一条边
  await expect(page.locator('.vue-flow__edge')).toHaveCount(1)
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '母女' })).toHaveCount(1)

  await page.locator('.vue-flow__edge-textwrapper').first().click({ button: 'right' })
  await page.locator('.cgraph-menu-item').filter({ hasText: '删除这条关系' }).click()
  const dialog = page.locator('.n-dialog').filter({ hasText: '删除关系' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '删除' }).click()
  await expect(dialog).toBeHidden()

  // 两端 id 不同也必须一起移除，否则删除后另一张卡会让边「复活」
  await expect.poll(async () => (await readWorkspace(CROSS_A_REL)).includes('r-a'), { timeout: 10_000 }).toBe(false)
  await expect.poll(async () => (await readWorkspace(CROSS_B_REL)).includes('r-b'), { timeout: 10_000 }).toBe(false)
  await expect(page.locator('.vue-flow__edge')).toHaveCount(0)
})

test('CG-27: 目录树性别色点——面板改性别写回 front matter，树上色点随之更新', async () => {
  await revealNode(QINSHUANG_REL)
  const dot = page.locator(`.file-tree-node[data-tree-path="${QINSHUANG_REL}"] .file-tree-gender`)
  await expect(dot).toHaveAttribute('title', '性别：女')
  await expect(dot).toBeVisible()
  // 改性别：面板下拉 → 落盘 → 树色点跟着变（不是只在画布内生效）
  await openGraph()
  await openPanelFor('秦霜儿')
  const panel = page.locator('.cgraph-panel')
  await panel.locator('.cgraph-field', { hasText: '性别' }).locator('select').selectOption('其他')
  await expectFileContains(QINSHUANG_REL, 'gender: 其他')
  await closePanel()
  await expect.poll(async () => dot.getAttribute('title'), { timeout: 10_000 }).toBe('性别：其他')
})

test('CG-28: 关系图排除清单——节点右键排除写入 .rel exclude、画布移除、已排除面板恢复', async () => {
  await openGraph(EXCLUDE_GRAPH_REL)
  await expect.poll(() => page.locator('.cgraph-card').count(), { timeout: 10_000 }).toBe(3)
  await expect(page.locator('.vue-flow__edge')).toHaveCount(1)

  // 排除那份不是角色卡的关系梳理笔记：只改 .rel，文件本身原样保留
  const noteNode = page.locator('.vue-flow__node').filter({ hasText: '人物关系网' }).first()
  await noteNode.click({ button: 'right' })
  await page.locator('.cgraph-menu').getByRole('menuitem', { name: '从此图排除' }).click()
  await expect.poll(() => page.locator('.cgraph-card').count(), { timeout: 10_000 }).toBe(2)
  await expect(page.getByRole('button', { name: '已排除（1）' })).toBeVisible()
  const relContent = await readWorkspace(EXCLUDE_GRAPH_REL)
  expect(relContent).toContain('"exclude"')
  expect(relContent).toContain('"人物关系网.md"')
  expect(await readWorkspace(EXCLUDE_NOTE_REL)).toContain('人物关系梳理笔记')
  expect((await readWorkspace(EXCLUDE_GRAPH_REL)).includes('"nodes"')).toBe(false)

  // 已排除面板列出路径并可恢复（恢复后再写回 .rel，节点重新进图）
  await page.getByRole('button', { name: '已排除（1）' }).click()
  await expect(page.locator('.cgraph-exclude-panel')).toContainText('人物关系网.md')
  await page.locator('.cgraph-exclude-panel').getByRole('button', { name: '恢复' }).click()
  await expect.poll(() => page.locator('.cgraph-card').count(), { timeout: 10_000 }).toBe(3)
  expect(await readWorkspace(EXCLUDE_GRAPH_REL)).not.toContain('人物关系网.md')
})
