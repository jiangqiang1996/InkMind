/**
 * 编辑器表单输入契约：时间轴 / 思维导图 / 角色关系图里**每一个可输入表单**逐项走查。
 *
 * 每个字段三连断言（用户视角的完整链路）：
 * 1. **能键入**：用真实按键路径逐键输入（`pressSequentially`，含全选替换），不是直接设值；
 * 2. **被使用**：输入立刻反映到画布/检查器/徽标/边标签等可见面；
 * 3. **被保存**：防抖落盘后磁盘内容包含该输入（或对非法值：内联/浮层报错 + 不落盘 + 回退）。
 *
 * 覆盖清单（对齐三个编辑器的全部 input/textarea/select）：
 * - .mind：节点标题、节点正文（就地编辑器，Enter/确定/取消）；
 * - .tl：检查器标题/时间短语/摘要、起始章号/结束章号（键入 + Enter/失焦提交、非法拒绝、清空未定位）、
 *        起始/结束刻度 select、刻度面板刻度名（Enter/失焦、空名拒绝）、新刻度名、画布就地改名；
 * - .rel：详情面板名称/定位/阵营/别名/标签、分期段类型/起始章/结束章/备注（内联报错不落盘）、
 *        连线弹窗关系类型/起始章/备注、章号游标（含越界钳制）、搜索框；
 * - 三份 JSON 源码面：逐键编辑合法即自动落盘、非法阻断；
 * - 中文输入法合成（CDP 真实合成事件）：四个代表性原生输入框（v-model 与 :value 两种绑定）
 *   合成期可键入、候选上屏后生效并落盘——CodeMirror 侧的 IME 契约另见 editor-ime-composition.spec.ts。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'
import { collapseVersionDrawer, closeAiPanel, openWorkspaceFile, retype } from './helpers/editor-nav'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = '表单输入校验'
const MIND_REL = '资料库/导图.mind'
const TL_REL = '资料库/时间轴.tl'
const TIME_TL_REL = '资料库/编年.tl'
const CARD_DIR = '设计/角色设计'
const REL_REL = `${CARD_DIR}/角色关系图.rel`
const CHENMO_REL = `${CARD_DIR}/陈默.md`
const BAILU_REL = `${CARD_DIR}/白鹭.md`

const MIND_CONTENT = JSON.stringify({
  version: 1,
  title: '根',
  children: [{ title: '甲' }, { title: '乙' }],
}, null, 2) + '\n'
const TL_CONTENT = JSON.stringify({
  version: 1,
  axis: 'chapter',
  items: [
    { id: 'e1', title: '事件一', chapter: 1 },
    { id: 'e2', title: '事件二', chapter: 3, endChapter: 4 },
  ],
}, null, 2) + '\n'
const TIME_TL_CONTENT = JSON.stringify({
  version: 1,
  axis: 'time',
  marks: [
    { id: 'm1', label: '天启元年' },
    { id: 'm2', label: '天启三年' },
  ],
  items: [{ id: 'e1', title: '纪元开端', from: 'm1' }],
}, null, 2) + '\n'
const CHENMO_CONTENT = [
  '---',
  'id: chen-mo',
  'name: 陈默',
  'role: 主角',
  'faction: 青云宗',
  'layout: { x: 120, y: 120 }',
  'relations:',
  '  - id: e-cb',
  '    to: bai-lu',
  '    stages:',
  '      - since: 1',
  '        type: 挚友',
  '---',
  '陈默，青云宗弟子。',
  '',
].join('\n')
const BAILU_CONTENT = ['---', 'id: bai-lu', 'name: 白鹭', 'layout: { x: 380, y: 220 }', '---', '白鹭，散修。', ''].join('\n')

interface TimelineFile {
  axis: string
  marks: Array<{ id: string; label: string }>
  items: Array<{ id: string; title: string; time?: string; summary?: string; chapter?: number | null; endChapter?: number | null; from?: string | null; to?: string | null }>
}

let session: ElectronSession
let page: Page
let cwd = ''

const readDisk = (rel: string) => readFile(join(cwd, rel), 'utf-8')
const readTimeline = async (rel: string): Promise<TimelineFile> => JSON.parse(await readDisk(rel)) as TimelineFile

/** 时间轴条目选择：条目右缘落点（绕过左侧徽标，不触发章纲跳转） */
async function selectTimelineItem(index = 0): Promise<void> {
  const item = page.locator('.tl-item').nth(index)
  const box = await item.boundingBox()
  await item.click({ position: { x: Math.max(4, (box?.width ?? 40) - 6), y: (box?.height ?? 30) / 2 } })
}

async function openFile(rel: string): Promise<void> {
  await openWorkspaceFile(page, rel)
  await collapseVersionDrawer(page)
  await closeAiPanel(page)
}

test.beforeAll(async () => {
  session = await launchElectronSession('editor-forms')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, '资料库'), { recursive: true })
  await mkdir(join(cwd, CARD_DIR), { recursive: true })
  await writeFile(join(cwd, MIND_REL), MIND_CONTENT, 'utf-8')
  await writeFile(join(cwd, TL_REL), TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, TIME_TL_REL), TIME_TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, REL_REL), '{\n  "version": 1\n}\n', 'utf-8')
  await writeFile(join(cwd, CHENMO_REL), CHENMO_CONTENT, 'utf-8')
  await writeFile(join(cwd, BAILU_REL), BAILU_CONTENT, 'utf-8')
  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
})

test.afterAll(async () => { await closeElectronSession(session) })

// ─────────────────────────────────────────────────────────────────────────────
// 思维导图（.mind）
// ─────────────────────────────────────────────────────────────────────────────
test('FORM-01: 思维导图就地编辑器——标题/正文逐键输入 → 画布生效 + 落盘；Enter 提交', async () => {
  await openFile(MIND_REL)
  await expect(page.locator('.mindmap-editor')).toBeVisible()
  const nodeTitle = (text: string) => page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: new RegExp(`^${text}$`) }) }).first().locator('span.ink-mm-title')
  const editor = page.locator('.mindmap-node-editor')

  // 标题：打开即全选，逐键输入替换 → Enter 提交
  await nodeTitle('甲').dblclick()
  await expect(editor).toBeVisible()
  await editor.locator('input').pressSequentially('甲改')
  await expect(editor.locator('input')).toHaveValue('甲改')
  await editor.locator('input').press('Enter')
  await expect(editor).toBeHidden()
  await expect.poll(async () => readDisk(MIND_REL), { timeout: 10_000 }).toContain('"甲改"')
  // 画布生效：节点标题已更新（旧标题消失）
  await expect(nodeTitle('甲改')).toBeVisible({ timeout: 10_000 })
  await expect(nodeTitle('甲')).toHaveCount(0)

  // 正文：textarea 逐键输入（含换行）→ 确定按钮提交 → 落盘 + 节点摘要行生效
  await nodeTitle('甲改').dblclick()
  await expect(editor).toBeVisible()
  const body = editor.locator('textarea')
  await body.pressSequentially('第一行正文')
  await body.press('Enter')
  await body.pressSequentially('第二行正文')
  await expect(body).toHaveValue('第一行正文\n第二行正文')
  await editor.getByRole('button', { name: '确定' }).click()
  await expect(editor).toBeHidden()
  await expect.poll(async () => readDisk(MIND_REL), { timeout: 10_000 }).toContain('"第一行正文\\n第二行正文"')
  // 节点正文摘要取首个非空行
  await expect(page.locator('.mindmap-editor')).toContainText('第一行正文')
})

test('FORM-02: 思维导图就地编辑器——取消丢弃键入，不改画布也不落盘', async () => {
  await openFile(MIND_REL)
  const before = await readDisk(MIND_REL)
  const nodeTitle = (text: string) => page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: new RegExp(`^${text}$`) }) }).first().locator('span.ink-mm-title')
  await nodeTitle('乙').dblclick()
  const editor = page.locator('.mindmap-node-editor')
  await expect(editor).toBeVisible()
  await editor.locator('input').pressSequentially('不该保存')
  await editor.getByRole('button', { name: '取消' }).click()
  await expect(editor).toBeHidden()
  await page.waitForTimeout(600)
  expect(await readDisk(MIND_REL)).toBe(before)
  await expect(nodeTitle('乙')).toBeVisible()
})

// ─────────────────────────────────────────────────────────────────────────────
// 时间轴（.tl）
// ─────────────────────────────────────────────────────────────────────────────
test('FORM-03: 时间轴检查器——标题/时间短语/摘要逐键输入 → 画布生效 + 落盘', async () => {
  await openFile(TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  await selectTimelineItem(0)
  const inspector = page.locator('.timeline-inspector')
  await expect(inspector).toBeVisible()

  // 标题：全选替换逐键输入 → 画布条目文本 + 落盘
  await retype(inspector.locator('.timeline-field', { hasText: '标题' }).locator('input'), '事件一改')
  await expect.poll(async () => (await readTimeline(TL_REL)).items[0]?.title, { timeout: 10_000 }).toBe('事件一改')
  await expect(page.locator('.tl-item-title').first()).toHaveText('事件一改')

  // 时间短语：落盘 + 条目提示里带上（窄条目不占画布宽度，放大后画布上才显示 ⏱ 短语）
  await retype(inspector.locator('.timeline-field', { hasText: '时间短语' }).locator('input'), '卯时')
  await expect.poll(async () => (await readTimeline(TL_REL)).items[0]?.time, { timeout: 10_000 }).toBe('卯时')
  await expect(page.locator('.tl-item').first()).toHaveAttribute('title', /卯时/)

  // 摘要：条目标题提示（tooltip）生效 + 落盘
  await retype(inspector.locator('.timeline-field', { hasText: '摘要' }).locator('textarea'), '摘要内容')
  await expect.poll(async () => (await readTimeline(TL_REL)).items[0]?.summary, { timeout: 10_000 }).toBe('摘要内容')
  await expect(page.locator('.tl-item').first()).toHaveAttribute('title', /摘要内容/)
})

test('FORM-04: 时间轴章号字段——键入 + Enter 提交生效；非法值报错回退；清空回未定位', async () => {
  await openFile(TL_REL)
  await selectTimelineItem(0)
  const inspector = page.locator('.timeline-inspector')
  const startInput = inspector.locator('.timeline-field', { hasText: '起始章号' }).locator('input')
  const endInput = inspector.locator('.timeline-field', { hasText: '结束章号' }).locator('input')

  // 起始章号：逐键输入 3 + Enter 提交 → 条目移到第 3 章 + 落盘
  await retype(startInput, '3')
  await startInput.press('Enter')
  await expect.poll(async () => (await readTimeline(TL_REL)).items[0]?.chapter, { timeout: 10_000 }).toBe(3)
  await expect(page.locator('.tl-item').first().locator('.tl-badge')).toHaveText('第3章')

  // 结束章号：逐键输入 5 + Enter → 第3–5章 + 落盘
  await retype(endInput, '5')
  await endInput.press('Enter')
  await expect.poll(async () => (await readTimeline(TL_REL)).items[0]?.endChapter, { timeout: 10_000 }).toBe(5)
  await expect(page.locator('.tl-item').first().locator('.tl-badge')).toHaveText('第3–5章')

  // 非法：0 → 浮层报错 + 输入回退原值 + 不落盘
  await retype(startInput, '0')
  await startInput.press('Enter')
  await expect(page.locator('.n-message').filter({ hasText: '章号必须是 1 起的整数' })).toBeVisible({ timeout: 5_000 })
  await expect(startInput).toHaveValue('3', { timeout: 5_000 })
  expect((await readTimeline(TL_REL)).items[0]?.chapter).toBe(3)

  // 非法：结束章号小于起始 → 报错 + 回退 + 不落盘
  await retype(endInput, '2')
  await endInput.press('Enter')
  await expect(page.locator('.n-message').filter({ hasText: '结束章号不能小于起始章号' })).toBeVisible({ timeout: 5_000 })
  await expect(endInput).toHaveValue('5', { timeout: 5_000 })
  expect((await readTimeline(TL_REL)).items[0]?.endChapter).toBe(5)

  // 清空起始章号 → 未定位（画布移除、停靠条出现）+ 落盘 null
  await retype(startInput, '')
  await startInput.press('Enter')
  await expect.poll(async () => (await readTimeline(TL_REL)).items[0]?.chapter ?? null, { timeout: 10_000 }).toBeNull()
  await expect(page.locator('.tl-dock')).toContainText('事件一改')
  // 复位：填回第 1 章
  await retype(startInput, '1')
  await startInput.press('Enter')
  await expect.poll(async () => (await readTimeline(TL_REL)).items[0]?.chapter, { timeout: 10_000 }).toBe(1)
})

test('FORM-05: 时间轴编年视图刻度 select——起始/结束刻度选择 → 徽标生效 + 落盘；逆序拒绝', async () => {
  await openFile(TIME_TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  await selectTimelineItem(0)
  const inspector = page.locator('.timeline-inspector')
  const fromSelect = inspector.locator('.timeline-field', { hasText: '起始刻度' }).locator('select')
  const toSelect = inspector.locator('.timeline-field', { hasText: '结束刻度' }).locator('select')

  // 起始刻度 → 天启三年（m2）：落盘 + 条目落到该刻度格
  // （横轴编年视图的单格条目不挂锚点徽标：锚点就在正上方的刻度尺上，逐条重复只会得到一排一模一样的日期徽标）
  await fromSelect.selectOption({ label: '天启三年' })
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).items[0]?.from, { timeout: 10_000 }).toBe('m2')
  await expect(page.locator('.tl-item').first()).toHaveAttribute('data-start', '1')
  await expect(page.locator('.tl-item').first().locator('.tl-badge')).toHaveCount(0)

  // 结束刻度早于起始 → 浮层报错 + 回退「（无）」+ 不落盘
  await toSelect.selectOption({ label: '天启元年' })
  await expect(page.locator('.n-message').filter({ hasText: '结束刻度不能早于起始刻度' })).toBeVisible({ timeout: 5_000 })
  await expect(toSelect).toHaveValue('')
  expect((await readTimeline(TIME_TL_REL)).items[0]?.to ?? null).toBeNull()

  // 正序区间：起始元年 → 结束三年 → 「天启元年 ~ 天启三年」+ 落盘
  await fromSelect.selectOption({ label: '天启元年' })
  await toSelect.selectOption({ label: '天启三年' })
  await expect.poll(async () => {
    const item = (await readTimeline(TIME_TL_REL)).items[0]
    return { from: item?.from, to: item?.to }
  }, { timeout: 10_000 }).toEqual({ from: 'm1', to: 'm2' })
  await expect(page.locator('.tl-item').first().locator('.tl-badge')).toHaveText('天启元年 ~ 天启三年')
})

test('FORM-06: 时间轴刻度面板——刻度名逐键改名（Enter/失焦）、空名拒绝、新增刻度', async () => {
  await openFile(TIME_TL_REL)
  await page.locator('.tl-marks-trigger').click()
  const marks = page.locator('.tl-marks-panel')
  await expect(marks).toBeVisible()

  // 改名：全选替换逐键输入 + Enter → 轴刻度标签生效 + 落盘
  const firstMark = marks.locator('.tl-mark-row').first().locator('.tl-mark-input')
  await retype(firstMark, '天启元年·改')
  await firstMark.press('Enter')
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).marks[0]?.label, { timeout: 10_000 }).toBe('天启元年·改')
  await expect(page.locator('.tl-slot-label[data-slot="0"]')).toHaveText('天启元年·改')

  // 空名：报错 + 回退原名 + 不落盘
  await retype(firstMark, '')
  await firstMark.press('Enter')
  await expect(page.locator('.n-message').filter({ hasText: '刻度名称不能为空' })).toBeVisible({ timeout: 5_000 })
  await expect(firstMark).toHaveValue('天启元年·改', { timeout: 5_000 })
  expect((await readTimeline(TIME_TL_REL)).marks[0]?.label).toBe('天启元年·改')

  // 新增刻度：逐键输入 + Enter → 行数 +1、轴标签 +1、落盘
  const addInput = marks.getByPlaceholder('新刻度名称，如 天启三年')
  await addInput.pressSequentially('新纪元')
  await addInput.press('Enter')
  await expect(marks.locator('.tl-mark-row')).toHaveCount(3, { timeout: 10_000 })
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).marks.map(mark => mark.label), { timeout: 10_000 }).toContain('新纪元')
  await expect(page.locator('.tl-slot-label[data-slot="2"]')).toHaveText('新纪元')
})

test('FORM-07: 时间轴画布就地改名——双击逐键输入 + Enter → 落盘', async () => {
  await openFile(TL_REL)
  await page.locator('.tl-item-title').first().dblclick()
  const inline = page.locator('.tl-inline-edit')
  await expect(inline).toBeVisible()
  await inline.pressSequentially('就地改名')
  await inline.press('Enter')
  await expect(inline).toHaveCount(0)
  await expect.poll(async () => (await readTimeline(TL_REL)).items[0]?.title, { timeout: 10_000 }).toBe('就地改名')
  await expect(page.locator('.tl-item-title').first()).toHaveText('就地改名')
})

// ─────────────────────────────────────────────────────────────────────────────
// 角色关系图（.rel + 角色卡）
// ─────────────────────────────────────────────────────────────────────────────
test('FORM-08: 关系图详情面板——名称/定位/阵营/别名/标签逐键输入 → 卡片生效 + 落盘', async () => {
  await openFile(REL_REL)
  await expect(page.locator('.cgraph-flow')).toBeVisible()
  await page.locator('.vue-flow__node').filter({ hasText: '陈默' }).first().click()
  const panel = page.locator('.cgraph-panel')
  await expect(panel).toBeVisible()
  const field = (label: string) => panel.locator('.cgraph-field').filter({ hasText: label }).locator('input')

  // 名称：逐键输入 → 卡片标题 + 落盘
  await retype(field('名称'), '陈默改')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('name: 陈默改')
  await expect(page.locator('.cgraph-card-name').filter({ hasText: '陈默改' })).toBeVisible({ timeout: 10_000 })

  // 定位 + 阵营：卡片元信息行「定位 · 阵营」+ 落盘
  await retype(field('定位'), '剑修')
  await retype(field('阵营'), '青云宗')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('role: 剑修')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('faction: 青云宗')
  await expect(page.locator('.cgraph-card').filter({ hasText: '陈默改' })).toContainText('剑修 · 青云宗', { timeout: 10_000 })

  // 别名 + 标签：逗号分隔 → 数组落盘
  await retype(field('别名'), '小陈，阿默')
  await retype(field('标签'), '主角')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('aliases: [小陈, 阿默]')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('tags: [主角]')
})

test('FORM-09: 关系图分期字段——类型/起始章/结束章/备注逐键输入 → 边标签生效 + 落盘；逆序内联报错', async () => {
  await openFile(REL_REL)
  await page.locator('.vue-flow__node').filter({ hasText: '陈默' }).first().click()
  const panel = page.locator('.cgraph-panel')
  await expect(panel).toBeVisible()
  const stage = panel.locator('.cgraph-stage').first()
  const stageField = (label: string) => stage.locator('.cgraph-stage-field').filter({ hasText: label }).locator('input')

  // 类型：逐键输入 → 游标落在该段时边标签生效 + 落盘
  await retype(stageField('类型'), '宿敌')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('type: 宿敌')
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '宿敌' })).toBeVisible({ timeout: 10_000 })

  // 起始章：逐键输入 10 → 落盘 since: 10
  await retype(stageField('起始章'), '10')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('since: 10')

  // 结束章小于起始 → 内联报错 + 不落盘（until 未写入）
  await retype(stageField('结束章'), '5')
  await expect(panel.locator('.cgraph-panel-error')).toContainText('结束章号不能小于起始章号', { timeout: 5_000 })
  await page.waitForTimeout(600)
  expect(await readDisk(CHENMO_REL)).not.toContain('until: 5')

  // 修正为 20 → 报错消失 + 落盘
  await retype(stageField('结束章'), '20')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('until: 20')
  await expect(panel.locator('.cgraph-panel-error')).toHaveCount(0)

  // 备注：逐键输入 → 落盘
  await retype(stageField('备注'), '决裂于北境')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('note: 决裂于北境')
})

test('FORM-10: 关系图连线弹窗——类型/起始章/备注逐键输入 → 建关系落盘 + 画布新边；非法起始章拒绝', async () => {
  await openFile(REL_REL)
  // 前序用例可能留着详情面板（面板绝对定位覆盖画布右缘）：关闭并重新取景，保证连线拖拽可命中
  const panel = page.locator('.cgraph-panel')
  if (await panel.count() > 0) await panel.getByRole('button', { name: '关闭' }).click()
  await expect(panel).toHaveCount(0)
  await page.locator('.cgraph-chip[aria-label="适应画布"]').click()
  await page.waitForTimeout(400)
  const fromNode = page.locator('.vue-flow__node').filter({ hasText: '白鹭' }).first()
  const toNode = page.locator('.vue-flow__node').filter({ hasText: '陈默' }).first()
  await fromNode.hover()
  const handleBox = await fromNode.locator('.vue-flow__handle.source').boundingBox()
  await toNode.hover()
  const targetBox = await toNode.locator('.vue-flow__handle.target').boundingBox()
  expect(handleBox).not.toBeNull()
  expect(targetBox).not.toBeNull()
  await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(handleBox!.x + handleBox!.width / 2 + 6, handleBox!.y + handleBox!.height / 2 + 6, { steps: 2 })
  await page.mouse.move(targetBox!.x + targetBox!.width / 2, targetBox!.y + targetBox!.height / 2, { steps: 10 })
  await page.mouse.up()
  const modal = page.locator('.cgraph-modal')
  await expect(modal).toBeVisible()

  // 非法起始章：报错 + 弹窗保留 + 不落盘
  await retype(modal.locator('.cgraph-connect-type'), '同窗')
  await retype(modal.locator('.cgraph-connect-since'), '0')
  await modal.getByRole('button', { name: '创建关系' }).click()
  await expect(page.locator('.n-message').filter({ hasText: '起始章号无效' })).toBeVisible({ timeout: 5_000 })
  await expect(modal).toBeVisible()

  // 合法：类型 + 起始章 7 + 备注 → 创建 → 落盘（有向类型只写来源卡：白鹭）+ 画布新边
  await retype(modal.locator('.cgraph-connect-since'), '7')
  await retype(modal.locator('.cgraph-connect-note'), '同学')
  await modal.getByRole('button', { name: '创建关系' }).click()
  await expect(modal).toHaveCount(0)
  await expect.poll(async () => {
    const disk = await readDisk(BAILU_REL)
    return { type: disk.includes('type: 同窗'), since: disk.includes('since: 7'), note: disk.includes('note: 同学') }
  }, { timeout: 10_000 }).toEqual({ type: true, since: true, note: true })
  // 有向类型只写来源侧：目标卡不得出现同窗
  expect(await readDisk(CHENMO_REL)).not.toContain('同窗')
  // 游标推到「最新」章号（新关系 since 7 才进入生效段）→ 边标签显示新类型
  await page.locator('.cgraph-chip').filter({ hasText: '最新' }).click()
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '同窗' })).toBeVisible({ timeout: 10_000 })
})

test('FORM-11: 关系图游标与搜索框——键入生效、越界钳制、Esc 清空', async () => {
  await openFile(REL_REL)
  const cursor = page.locator('.cgraph-cursor-input')
  // 游标：逐键输入合法值 → 边阶段随游标切换（e-cb 游标 10 生效段为宿敌）
  await retype(cursor, '10')
  await expect(cursor).toHaveValue('10')
  await expect(page.locator('.vue-flow__edge-text').filter({ hasText: '宿敌' })).toBeVisible({ timeout: 10_000 })
  // 越界钳制：0 → 1（不落「无分期生效」的误导态）
  await retype(cursor, '0')
  await expect.poll(async () => cursor.inputValue(), { timeout: 5_000 }).toBe('1')
  // 搜索：逐键输入命中计数 → Esc 清空
  const search = page.locator('.cgraph-search')
  await search.pressSequentially('陈')
  await expect(page.locator('.cgraph-search-hint')).toContainText('1 / 2')
  await search.press('Escape')
  await expect(search).toHaveValue('')
})

// ─────────────────────────────────────────────────────────────────────────────
// 中文输入法合成期输入（CDP 真实合成事件，覆盖原生输入框而非 CodeMirror）
// ─────────────────────────────────────────────────────────────────────────────
test('FORM-13: 中文输入法合成——四个代表性输入框（v-model 与 :value 两种绑定）合成期可键入、上屏后生效并落盘', async () => {
  const cdp = await page.context().newCDPSession(page)
  /** 合成期中间字母（拼音）→ 候选上屏终稿：验证受控输入不会被重渲染冲掉合成文本 */
  const composeAndCommit = async (input: import('@playwright/test').Locator, letters: string, final: string) => {
    await input.click()
    await input.press('Control+a')
    await cdp.send('Input.imeSetComposition', { text: letters, selectionStart: letters.length, selectionEnd: letters.length })
    await expect(input).toHaveValue(letters)
    await cdp.send('Input.insertText', { text: final })
    await expect(input).toHaveValue(final)
  }

  // 1) 时间轴检查器标题（v-model + @input）
  await openFile(TL_REL)
  await selectTimelineItem(0)
  const inspector = page.locator('.timeline-inspector')
  await composeAndCommit(inspector.locator('.timeline-field', { hasText: '标题' }).locator('input'), 'hecheng', '合成标题')
  await expect.poll(async () => (await readTimeline(TL_REL)).items[0]?.title, { timeout: 10_000 }).toBe('合成标题')
  await expect(page.locator('.tl-item-title').first()).toHaveText('合成标题')

  // 2) 时间轴刻度名（:value + @input 直接改模型，受控输入最高风险面）
  await openFile(TIME_TL_REL)
  await page.locator('.tl-marks-trigger').click()
  const marks = page.locator('.tl-marks-panel')
  await expect(marks).toBeVisible()
  const markInput = marks.locator('.tl-mark-row').first().locator('.tl-mark-input')
  await composeAndCommit(markInput, 'kedu', '合成刻度')
  await markInput.press('Enter')
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).marks[0]?.label, { timeout: 10_000 }).toBe('合成刻度')
  await expect(page.locator('.tl-slot-label[data-slot="0"]')).toHaveText('合成刻度')

  // 3) 关系图详情面板名称（v-model + @input，编辑即保存）
  await openFile(REL_REL)
  await page.locator('.vue-flow__node').filter({ hasText: '陈默' }).first().click()
  const panel = page.locator('.cgraph-panel')
  await expect(panel).toBeVisible()
  await composeAndCommit(panel.locator('.cgraph-field').filter({ hasText: '名称' }).locator('input'), 'mingzi', '合成名字')
  await expect.poll(() => readDisk(CHENMO_REL), { timeout: 10_000 }).toContain('name: 合成名字')
  await expect(page.locator('.cgraph-card-name').filter({ hasText: '合成名字' })).toBeVisible({ timeout: 10_000 })

  // 4) 思维导图就地编辑器标题（v-model，Enter 提交）
  await openFile(MIND_REL)
  await page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: '甲改' }) }).first().locator('span.ink-mm-title').dblclick()
  const nodeEditor = page.locator('.mindmap-node-editor')
  await expect(nodeEditor).toBeVisible()
  await composeAndCommit(nodeEditor.locator('input'), 'jiedian', '合成节点')
  await nodeEditor.locator('input').press('Enter')
  await expect.poll(() => readDisk(MIND_REL), { timeout: 10_000 }).toContain('合成节点')
  await expect(page.locator('.mindmap-editor')).toContainText('合成节点', { timeout: 10_000 })

  await cdp.detach()
})

// ─────────────────────────────────────────────────────────────────────────────
// 三份 JSON 源码面（.mind / .tl / .rel）
// ─────────────────────────────────────────────────────────────────────────────
test('FORM-12: 三份源码面逐键编辑——合法即自动落盘并回渲染，非法阻断', async () => {
  // .mind：改根标题
  await openFile(MIND_REL)
  await page.locator('.mindmap-mode-switch').getByRole('button', { name: '源码' }).click()
  const mindSource = page.locator('.json-source-editor .cm-content')
  await expect(mindSource).toBeVisible()
  await mindSource.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText(JSON.stringify({ version: 1, title: '源码根', children: [{ title: '甲改' }] }, null, 2) + '\n')
  await expect.poll(() => readDisk(MIND_REL), { timeout: 10_000 }).toContain('"源码根"')
  await page.locator('.json-source-foot').getByRole('button', { name: '应用并返回导图' }).click()
  await expect(page.locator('.mindmap-editor')).toContainText('源码根', { timeout: 10_000 })

  // .tl：改事件标题 + 非法 JSON 阻断
  await openFile(TL_REL)
  await page.locator('.timeline-mode-switch').getByRole('button', { name: '源码' }).click()
  const tlSource = page.locator('.json-source-editor .cm-content')
  await expect(tlSource).toBeVisible()
  const beforeTl = await readDisk(TL_REL)
  await tlSource.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText('{ 坏掉的')
  await expect(page.locator('.json-source-notice')).toContainText('JSON 语法错误')
  await expect(page.locator('.json-source-foot').getByRole('button', { name: '保存' })).toBeDisabled()
  await page.waitForTimeout(600)
  expect(await readDisk(TL_REL)).toBe(beforeTl)
  await page.locator('.json-source-foot').getByRole('button', { name: '放弃草稿' }).click()
  await expect(page.locator('.json-source-notice')).toHaveCount(0)

  // .rel：写取景 → 落盘
  await openFile(REL_REL)
  await page.locator('.cgraph-mode-switch').getByRole('button', { name: '源码' }).click()
  const relSource = page.locator('.json-source-editor .cm-content')
  await expect(relSource).toBeVisible()
  await relSource.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText('{\n  "version": 1,\n  "view": {\n    "x": 12,\n    "y": 34,\n    "zoom": 1.5\n  }\n}\n')
  await expect.poll(() => readDisk(REL_REL), { timeout: 10_000 }).toContain('"zoom": 1.5')
  await page.locator('.json-source-foot').getByRole('button', { name: '应用并返回画布' }).click()
  await expect(page.locator('.cgraph-flow')).toBeVisible()
})

// ─────────────────────────────────────────────────────────────────────────────
// 三份 JSON 源码面：超长内容必须在面板内滚动（回归：vue-codemirror 根节点
// display:contents 未夺回盒模型时，.cm-editor 按内容撑高、底栏与滚动条一起被裁掉）
// ─────────────────────────────────────────────────────────────────────────────
async function expectSourcePaneScrollable(label: string): Promise<void> {
  const host = page.locator('.outline-canvas-wrap')
  const pane = page.locator('.json-source-pane')
  await expect(pane, `${label}：源码面应可见`).toBeVisible()
  const [hostBox, paneBox] = await Promise.all([host.boundingBox(), pane.boundingBox()])
  expect(hostBox, `${label}：宿主应有可见盒子`).not.toBeNull()
  expect(paneBox, `${label}：源码面应有可见盒子`).not.toBeNull()
  // 源码面整体收在宿主卡片内（修复前 CM 按内容撑高，底栏被推到视口外）
  expect(paneBox!.y + paneBox!.height, `${label}：源码面不得溢出宿主`).toBeLessThanOrEqual(hostBox!.y + hostBox!.height + 1)
  await expect(page.locator('.json-source-foot'), `${label}：底栏应常驻可见`).toBeVisible()
  const metrics = await page.locator('.json-source-editor .cm-scroller').evaluate(el => ({
    overflowY: getComputedStyle(el).overflowY,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }))
  expect(metrics.overflowY, `${label}：滚动容器应为 auto`).toBe('auto')
  expect(metrics.scrollHeight, `${label}：长源码应产生可滚动高度`).toBeGreaterThan(metrics.clientHeight + 10)
  // 真实滚轮/键盘路径：Ctrl+End 到文末，滚动容器必须真的动了
  await page.locator('.json-source-editor .cm-content').click()
  await page.keyboard.press('Control+End')
  await expect.poll(
    () => page.locator('.json-source-editor .cm-scroller').evaluate(el => el.scrollTop),
    { message: `${label}：Ctrl+End 应滚到文末` },
  ).toBeGreaterThan(0)
}

test('FORM-14: 三份源码面超长内容在面板内滚动——不撑破宿主、底栏常驻', async () => {
  const longMind = JSON.stringify({
    version: 1,
    title: '长源码根',
    children: Array.from({ length: 120 }, (_, index) => ({ title: `节点 ${index + 1}` })),
  }, null, 2) + '\n'
  await openFile(MIND_REL)
  await page.locator('.mindmap-mode-switch').getByRole('button', { name: '源码' }).click()
  await page.locator('.json-source-editor .cm-content').click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText(longMind)
  await expectSourcePaneScrollable('思维导图源码')

  const longTimeline = JSON.stringify({
    version: 1,
    axis: 'chapter',
    items: Array.from({ length: 120 }, (_, index) => ({ id: `e${index + 1}`, title: `事件 ${index + 1}`, chapter: index + 1 })),
  }, null, 2) + '\n'
  await openFile(TL_REL)
  await page.locator('.timeline-mode-switch').getByRole('button', { name: '源码' }).click()
  await page.locator('.json-source-editor .cm-content').click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText(longTimeline)
  await expectSourcePaneScrollable('时间轴源码')

  const longGraph = JSON.stringify({
    version: 1,
    view: { x: 0, y: 0, zoom: 1 },
    exclude: Array.from({ length: 120 }, (_, index) => `设计/角色设计/角色${index + 1}.md`),
  }, null, 2) + '\n'
  await openFile(REL_REL)
  await page.locator('.cgraph-mode-switch').getByRole('button', { name: '源码' }).click()
  await page.locator('.json-source-editor .cm-content').click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText(longGraph)
  await expectSourcePaneScrollable('角色关系图源码')
})
