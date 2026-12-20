/**
 * 时间轴（.tl, JSON 存储）e2e：自研离散槽位画布 + JSON 源码双模式。
 *
 * 覆盖矩阵（对齐 TimelineEditor.vue / TimelineCanvas.vue / timeline-format.ts / timeline-layout.ts 全行为面）：
 * - 目录树 TL 徽章；.tl 打开画布编辑器并渲染「第N章」刻度与条目；
 * - 检查器编辑标题/时间短语/摘要写回磁盘；起始/结束章号落位与范围；
 * - 拖动条目改章（吸附到格）；拖右端手柄伸缩范围；键盘 ←/→ 移动与 Shift+←/→ 伸缩；
 * - 「＋ 事件」落未定位（停靠条）；停靠条拖入画布落位；双击空白在指定格新增；双击条目就地改名；
 * - 编年视图：管理刻度（增/改/排序/删除）、检查器选择起止刻度、删除被引用刻度的确认与未定位回收；
 * - 章号徽标点击跳转章纲；编年视图的章号次级徽标同样可跳转；源码面非法 JSON 阻断、合法自动落盘、应用并返回画布；
 * - 应用内写入触发热刷新；撤销/重做闭环；
 * - 视图切换（章节视图/编年视图）是纯读法：不写盘、两族锚点并存且各自落位（倒叙双锚条目）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

async function confirmDeleteEvent(page: Page): Promise<void> {
  const dialog = page.locator('.n-dialog').filter({ hasText: '删除事件' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '删除' }).click()
  await expect(dialog).toBeHidden()
}

const NOVEL = '时间轴验证'
const TL_REL = '资料库/主线.tl'
const TIME_TL_REL = '资料库/编年.tl'
/** 双锚用例文件：一条仅章号、一条仅刻度、一条双锚（倒叙叙述） */
const DUAL_TL_REL = '资料库/倒叙.tl'
const TL_CONTENT = JSON.stringify({
  version: 1,
  axis: 'chapter',
  items: [
    { id: 'e1', title: '早朝', time: '卯时', chapter: 1 },
    { id: 'e2', title: '夜宴', time: '戌时', chapter: 3, endChapter: 4 },
  ],
}, null, 2) + '\n'
const TIME_TL_CONTENT = JSON.stringify({
  version: 1,
  axis: 'time',
  marks: [
    { id: 'm1', label: '天启元年' },
    { id: 'm2', label: '天启三年' },
  ],
  items: [
    { id: 'e1', title: '纪元开端', from: 'm1' },
  ],
}, null, 2) + '\n'
const DUAL_TL_CONTENT = JSON.stringify({
  version: 1,
  axis: 'chapter',
  marks: [
    { id: 'm1', label: '洪武元年' },
    { id: 'm2', label: '天启三年' },
  ],
  items: [
    { id: 'e1', title: '当朝早朝', chapter: 2 },
    { id: 'e2', title: '远古预言', from: 'm1' },
    { id: 'e3', title: '灭门之夜', chapter: 30, from: 'm1' },
  ],
}, null, 2) + '\n'

interface TimelineFile {
  version: number
  axis: string
  marks: Array<{ id: string; label: string }>
  items: Array<{ id: string; title: string; chapter?: number; endChapter?: number; from?: string; to?: string; time?: string; summary?: string }>
}

let session: ElectronSession
let page: Page
let cwd = ''

test.beforeAll(async () => {
  session = await launchElectronSession('timeline-editor')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, '资料库'), { recursive: true })
  await mkdir(join(cwd, '章纲'), { recursive: true })
  await writeFile(join(cwd, TL_REL), TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, TIME_TL_REL), TIME_TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, DUAL_TL_REL), DUAL_TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, '章纲/0001-开端.md'), '# 第一章 开端\n', 'utf-8')
  await writeFile(join(cwd, '章纲/0004-转折.md'), '# 第四章 转折\n', 'utf-8')

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

async function openFromData(relPath: string): Promise<void> {
  await page.locator('.section-btn').filter({ hasText: '资料' }).click()
  const node = page.locator(`.file-tree-node[data-tree-path="${relPath}"]`)
  if (!(await node.isVisible().catch(() => false))) {
    const slash = relPath.lastIndexOf('/')
    await page.locator(`.file-tree-node[data-tree-path="${relPath.slice(0, slash)}"]`).click()
  }
  await node.click()
}

async function readTimeline(relPath: string): Promise<TimelineFile> {
  return JSON.parse(await readFile(join(cwd, relPath), 'utf-8')) as TimelineFile
}

/** 槽宽（px）：读画布轨道上的权威 CSS 变量（禁从标签盒宽推断——盒宽含内边距） */
async function slotWidth(): Promise<number> {
  const raw = await page.locator('.tl-ruler').evaluate(element => getComputedStyle(element).getPropertyValue('--tl-slot-w'))
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) && value > 0 ? value : 96
}

/** 横向滚动画布，把目标槽位带进可视区（标签按可见范围窗口化渲染，越界不渲染） */
async function showSlot(slot: number): Promise<void> {
  const width = await slotWidth()
  const target = Math.max(0, slot * width - width)
  const canvas = page.locator('.tl-canvas')
  await canvas.evaluate((element, left) => {
    element.scrollLeft = left
  }, target)
  await expect.poll(() => canvas.evaluate(element => Math.round(element.scrollLeft)), { timeout: 5_000 }).toBe(Math.round(target))
  await expect(page.locator(`.tl-slot-label[data-slot="${slot}"]`)).toHaveCount(1, { timeout: 5_000 })
}

/** 画布内容坐标 → 页面坐标（横向取槽中心，纵向取轨道条目行） */
async function pointAtSlot(slot: number): Promise<{ x: number; y: number }> {
  await showSlot(slot)
  const width = await slotWidth()
  const canvasBox = await page.locator('.tl-canvas').boundingBox()
  const lanesBox = await page.locator('.tl-lanes').boundingBox()
  const scrollLeft = await page.locator('.tl-canvas').evaluate(element => element.scrollLeft)
  expect(canvasBox).not.toBeNull()
  expect(lanesBox).not.toBeNull()
  return { x: canvasBox!.x + slot * width - scrollLeft + width / 2, y: lanesBox!.y + 20 }
}

function item(title: string) {
  return page.locator('.tl-item').filter({ hasText: title }).first()
}

/** 拖动条目：以槽宽为步长移动 delta 格（吸附语义与鼠标位移一致） */
async function dragItem(title: string, deltaSlots: number): Promise<void> {
  const target = item(title)
  await expect(target).toBeVisible()
  const box = await target.boundingBox()
  expect(box).not.toBeNull()
  const width = await slotWidth()
  const startX = box!.x + box!.width / 2
  const startY = box!.y + box!.height / 2
  await page.mouse.move(startX, startY)
  await page.mouse.down()
  await page.mouse.move(startX + 4, startY, { steps: 2 })
  await page.mouse.move(startX + width * deltaSlots, startY, { steps: 10 })
  await page.mouse.up()
}

test('TL-01: TL 徽章；.tl 打开画布并渲染「第N章」刻度与条目', async () => {
  await openFromData(TL_REL)
  await expect(page.locator(`.file-tree-node[data-tree-path="${TL_REL}"] .ink-doc-badge`)).toHaveText('TL')
  await expect(page.locator('.timeline-editor')).toBeVisible()
  await expect(page.locator('.file-tab.active')).toContainText('主线.tl')
  await expect(item('早朝')).toBeVisible({ timeout: 10_000 })
  await expect(item('夜宴')).toBeVisible()
  await expect(page.locator('.tl-slot-label[data-slot="0"]')).toHaveText('第1章')
  await expect(page.locator('.tl-slot-label[data-slot="3"]')).toHaveText('第4章')
  // 章号徽标显示锚点；范围条目给「第3–4章」
  await expect(item('早朝').locator('.tl-badge')).toHaveText('第1章')
  await expect(item('夜宴').locator('.tl-badge')).toHaveText('第3–4章')
  await expect(page.locator('.tl-dock')).toHaveCount(0)
})

test('TL-02: 检查器编辑标题/时间短语/摘要写回磁盘 JSON', async () => {
  await openFromData(TL_REL)
  await item('早朝').click()
  const inspector = page.locator('.timeline-inspector')
  await expect(inspector).toBeVisible()
  await expect(inspector.locator('.timeline-inspector-anchor')).toContainText('第1章')
  await inspector.locator('.timeline-field', { hasText: '标题' }).locator('input').fill('早朝改')
  await inspector.locator('.timeline-field', { hasText: '时间短语' }).locator('input').fill('清晨')
  await inspector.locator('.timeline-field', { hasText: '摘要' }).locator('textarea').fill('新的摘要')
  await expect.poll(async () => {
    const parsed = await readTimeline(TL_REL)
    return { title: parsed.items[0].title, time: parsed.items[0].time, summary: parsed.items[0].summary }
  }, { timeout: 10_000 }).toEqual({ title: '早朝改', time: '清晨', summary: '新的摘要' })
})

test('TL-03: 拖动条目改章（吸附到格）并写回磁盘；撤销恢复', async () => {
  await openFromData(TL_REL)
  await expect(item('早朝改')).toBeVisible()
  const before = (await readTimeline(TL_REL)).items.find(entry => entry.title === '早朝改')?.chapter
  await dragItem('早朝改', 3)
  await expect.poll(async () => (await readTimeline(TL_REL)).items.find(entry => entry.title === '早朝改')?.chapter, { timeout: 10_000 }).not.toBe(before)
  const moved = (await readTimeline(TL_REL)).items.find(entry => entry.title === '早朝改')?.chapter
  expect(moved).toBe((before ?? 1) + 3)
  await page.getByRole('button', { name: '撤销' }).click()
  await expect.poll(async () => (await readTimeline(TL_REL)).items.find(entry => entry.title === '早朝改')?.chapter, { timeout: 10_000 }).toBe(before)
})

test('TL-04: 拖右端手柄伸缩范围；Shift+←/→ 键盘伸缩与 ←/→ 移动', async () => {
  await openFromData(TL_REL)
  await expect(item('夜宴')).toBeVisible()
  // 拖右端手柄：第 3–4 章 → 第 3–6 章（+2 格）
  const target = item('夜宴')
  const handle = await target.locator('.tl-handle-right').boundingBox()
  const handleLeft = await target.locator('.tl-handle-left').boundingBox()
  expect(handle).not.toBeNull()
  expect(handleLeft).not.toBeNull()
  const width = await slotWidth()
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2)
  await page.mouse.down()
  await page.mouse.move(handle!.x + handle!.width / 2 + width * 2, handle!.y + handle!.height / 2, { steps: 10 })
  await page.mouse.up()
  await expect.poll(async () => (await readTimeline(TL_REL)).items.find(entry => entry.title === '夜宴')?.endChapter, { timeout: 10_000 }).toBe(6)
  // 键盘：选中后 Shift+← 收一格，再 → 整体移一格
  await item('夜宴').click()
  await page.locator('.tl-canvas').press('Shift+ArrowLeft')
  await expect.poll(async () => (await readTimeline(TL_REL)).items.find(entry => entry.title === '夜宴')?.endChapter, { timeout: 10_000 }).toBe(5)
  await page.locator('.tl-canvas').press('ArrowRight')
  await expect.poll(async () => {
    const entry = (await readTimeline(TL_REL)).items.find(candidate => candidate.title === '夜宴')
    return { chapter: entry?.chapter, endChapter: entry?.endChapter }
  }, { timeout: 10_000 }).toEqual({ chapter: 4, endChapter: 6 })
  // 复位：撤销三次回到 3–4（拖手柄 / 键盘收一格 / 键盘移一格各一条历史）
  await page.getByRole('button', { name: '撤销' }).click()
  await page.getByRole('button', { name: '撤销' }).click()
  await page.getByRole('button', { name: '撤销' }).click()
  await expect.poll(async () => {
    const entry = (await readTimeline(TL_REL)).items.find(candidate => candidate.title === '夜宴')
    return { chapter: entry?.chapter, endChapter: entry?.endChapter }
  }, { timeout: 10_000 }).toEqual({ chapter: 3, endChapter: 4 })
})

test('TL-05: 「＋ 事件」落未定位并出停靠条；拖停靠条入画布落位', async () => {
  await openFromData(TL_REL)
  const before = (await readTimeline(TL_REL)).items.length
  await page.getByRole('button', { name: '＋ 事件' }).click()
  await expect.poll(async () => (await readTimeline(TL_REL)).items.length, { timeout: 10_000 }).toBe(before + 1)
  const dock = page.locator('.tl-dock')
  await expect(dock).toBeVisible()
  const chip = dock.locator('.tl-dock-chip').first()
  await expect(chip).toHaveText('新事件')
  // 拖到第 8 章格上落位
  const target = await pointAtSlot(7)
  const chipBox = await chip.boundingBox()
  expect(chipBox).not.toBeNull()
  await page.mouse.move(chipBox!.x + chipBox!.width / 2, chipBox!.y + chipBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(chipBox!.x + chipBox!.width / 2 + 30, chipBox!.y - 40, { steps: 5 })
  await page.mouse.move(target.x, target.y, { steps: 12 })
  await page.mouse.up()
  await expect.poll(async () => (await readTimeline(TL_REL)).items.at(-1)?.chapter, { timeout: 10_000 }).toBe(8)
  await expect(page.locator('.tl-dock')).toHaveCount(0)
  // 删除该事件（检查器）恢复
  await page.locator('.timeline-inspector').getByRole('button', { name: '删除事件' }).click()
  await confirmDeleteEvent(page)
  await expect.poll(async () => (await readTimeline(TL_REL)).items.length, { timeout: 10_000 }).toBe(before)
})

test('TL-06: 双击空白新增定位条目；双击条目就地改名；右键菜单删除', async () => {
  await openFromData(TL_REL)
  const before = (await readTimeline(TL_REL)).items.length
  // 「测量 → 双击」之间画布可能被重排（热刷新遗留重渲染/滚动）：有界重试一次，误建项先删掉
  let created: TimelineFile['items'][number] | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    const point = await pointAtSlot(5)
    await page.mouse.dblclick(point.x, point.y)
    await expect.poll(async () => (await readTimeline(TL_REL)).items.length, { timeout: 10_000 }).toBe(before + 1)
    created = (await readTimeline(TL_REL)).items.at(-1)
    if (created?.chapter === 6) break
    await page.locator(`.tl-item[data-item-id="${created?.id}"]`).click({ button: 'right' })
    await page.locator('.timeline-menu-item').filter({ hasText: '删除事件' }).click()
    await confirmDeleteEvent(page)
    await expect.poll(async () => (await readTimeline(TL_REL)).items.length, { timeout: 10_000 }).toBe(before)
  }
  expect(created?.chapter).toBe(6)
  // 双击条目就地改名（Enter 提交）
  const createdItem = page.locator(`.tl-item[data-item-id="${created?.id}"]`)
  await createdItem.dblclick()
  const inline = page.locator('.tl-inline-edit')
  await expect(inline).toBeVisible()
  // 就地改名期间键盘归输入框：Backspace/方向键只改文本，不得把事件删掉或挪走
  // （后台热刷新不得打断正在进行的改名：重载会重建输入框、焦点丢失后按键落到画布 → 删掉事件）
  await inline.fill('改名')
  await inline.press('ArrowLeft')
  await inline.press('Backspace')
  await expect(inline).toHaveValue('名')
  await expect(page.locator('.tl-item')).toHaveCount(before + 1)
  await inline.fill('双击新增事件')
  await inline.press('Enter')
  await expect.poll(async () => (await readTimeline(TL_REL)).items.at(-1)?.title, { timeout: 10_000 }).toBe('双击新增事件')
  // 右键菜单删除
  await item('双击新增事件').click({ button: 'right' })
  await page.locator('.timeline-menu-item').filter({ hasText: '删除事件' }).click()
  await confirmDeleteEvent(page)
  await expect.poll(async () => (await readTimeline(TL_REL)).items.length, { timeout: 10_000 }).toBe(before)
})

test('TL-07: 编年视图——管理刻度（增/改/排序/删除）与检查器选择起止刻度', async () => {
  await openFromData(TIME_TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  await expect(page.locator('.tl-slot-label[data-slot="0"]')).toHaveText('天启元年')
  await expect(item('纪元开端')).toBeVisible()
  // 添加刻度
  await page.getByRole('button', { name: '时间刻度（2）' }).click()
  const panel = page.locator('.tl-marks-panel')
  await expect(panel).toBeVisible()
  await panel.getByLabel('新刻度名称').fill('天启七年')
  await panel.getByRole('button', { name: '添加刻度' }).click()
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).marks.length, { timeout: 10_000 }).toBe(3)
  // 改名（Enter 提交）
  const row = panel.locator('.tl-mark-row').nth(2)
  await row.locator('.tl-mark-input').fill('天启九年')
  await row.locator('.tl-mark-input').press('Enter')
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).marks[2].label, { timeout: 10_000 }).toBe('天启九年')
  // 上移一次（顺序即轴顺序）
  await row.getByRole('button', { name: '上移刻度' }).click()
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).marks.map(mark => mark.label).join('|'), { timeout: 10_000 }).toBe('天启元年|天启九年|天启三年')
  // 收起面板 → 检查器为条目设置起止刻度（from/to）
  await page.locator('.tl-marks-trigger').click()
  await expect(panel).toBeHidden()
  await item('纪元开端').click()
  const inspector = page.locator('.timeline-inspector')
  await inspector.locator('.timeline-field', { hasText: '起始刻度' }).locator('select').selectOption({ label: '天启元年' })
  await inspector.locator('.timeline-field', { hasText: '结束刻度' }).locator('select').selectOption({ label: '天启三年' })
  await expect.poll(async () => {
    const entry = (await readTimeline(TIME_TL_REL)).items[0]
    return { from: entry.from, to: entry.to }
  }, { timeout: 10_000 }).toEqual({ from: 'm1', to: 'm2' })
  await expect(inspector.locator('.timeline-inspector-anchor')).toContainText('天启元年 ~ 天启三年')
  // 删除被引用的刻度：应用内确认后条目回落未定位
  await page.locator('.tl-marks-trigger').click()
  await expect(panel).toBeVisible()
  await panel.locator('.tl-mark-row').first().getByRole('button', { name: '删除刻度' }).click()
  const removeDialog = page.locator('.n-dialog').filter({ hasText: '删除刻度' })
  await expect(removeDialog).toBeVisible()
  await removeDialog.getByRole('button', { name: '删除' }).click()
  await expect(removeDialog).toBeHidden()
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).marks.length, { timeout: 10_000 }).toBe(2)
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).items[0]?.from ?? null, { timeout: 10_000 }).toBeNull()
  await expect(page.locator('.tl-dock')).toBeVisible()
})

test('TL-07b: 清空起始刻度会一并清掉结束刻度，不写出无法解析的非法锚点', async () => {
  await openFromData(TIME_TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  // TL-07 删掉了被引用刻度，条目停在未定位停靠条：先选中再重新锚定
  const chip = page.locator('.tl-dock-chip').first()
  if (await chip.isVisible()) await chip.click()
  else await item('纪元开端').click()
  const inspector = page.locator('.timeline-inspector')
  await inspector.locator('.timeline-field', { hasText: '起始刻度' }).locator('select').selectOption({ index: 1 })
  await inspector.locator('.timeline-field', { hasText: '结束刻度' }).locator('select').selectOption({ index: 2 })
  await expect.poll(async () => {
    const entry = (await readTimeline(TIME_TL_REL)).items[0]
    return { from: entry.from, to: entry.to }
  }, { timeout: 10_000 }).toMatchObject({ to: expect.any(String) })

  // 清空起始刻度：结束刻度必须一并清掉（有 to 无 from 会让整份 .tl 解析失败）
  await inspector.locator('.timeline-field', { hasText: '起始刻度' }).locator('select').selectOption({ label: '（未定位）' })
  await expect.poll(async () => {
    const entry = (await readTimeline(TIME_TL_REL)).items[0]
    return { from: entry.from ?? null, to: entry.to ?? null }
  }, { timeout: 10_000 }).toEqual({ from: null, to: null })
  // 重开仍能按画布解析（文件始终是合法 JSON）
  await openFromData(TIME_TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  await expect(page.locator('.timeline-error')).toHaveCount(0)
})

test('TL-08: 章号徽标点击跳转章纲；编年视图的刻度徽标是展示位（不可跳转）', async () => {
  await openFromData(TL_REL)
  await expect(item('早朝改')).toBeVisible()
  await item('早朝改').locator('.tl-badge').click()
  await expect(page.locator('.file-tab.active')).toContainText('0001-开端.md')
  // 编年视图：TL-07 删掉了被引用的刻度，条目先回落未定位——从停靠条选中并重新锚定后再断言徽标
  await openFromData(TIME_TL_REL)
  const chip = page.locator('.tl-dock-chip').first()
  await expect(chip).toBeVisible()
  await chip.click()
  const inspector = page.locator('.timeline-inspector')
  await inspector.locator('.timeline-field', { hasText: '起始刻度' }).locator('select').selectOption({ index: 1 })
  await expect(item('纪元开端')).toBeVisible()
  // 横轴编年视图的单格条目不挂锚点徽标（锚点在刻度尺上）；锚点徽标出现时也只是展示位，不可跳转
  await expect(item('纪元开端').locator('.tl-badge')).toHaveCount(0)
  await inspector.locator('.timeline-field', { hasText: '结束刻度' }).locator('select').selectOption({ index: 2 })
  await expect(item('纪元开端').locator('.tl-badge')).toBeVisible()
  await expect(item('纪元开端').locator('.tl-badge')).not.toHaveClass(/is-clickable/)
  // 等落盘稳定（下一条用例以磁盘快照做前后对比）
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).items[0]?.from ?? null, { timeout: 10_000 }).not.toBeNull()
})

test('TL-09: 源码模式非法 JSON 报错并阻断保存；合法编辑自动落盘', async () => {
  await openFromData(TIME_TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  const before = await readFile(join(cwd, TIME_TL_REL), 'utf-8')
  await page.getByRole('button', { name: '源码' }).click()
  await expect(page.locator('.json-source-editor .cm-content')).toContainText('"axis": "time"')
  await page.locator('.json-source-editor .cm-content').click()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('[]')
  await expect(page.locator('.json-source-notice')).toBeVisible()
  await expect(page.locator('.json-source-foot').getByRole('button', { name: '保存' })).toBeDisabled()
  await page.waitForTimeout(600)
  expect(await readFile(join(cwd, TIME_TL_REL), 'utf-8')).toBe(before)
  // 合法编辑自动落盘：追一条锚定到「天启三年」的事件
  const marks = (await readTimeline(TIME_TL_REL)).marks
  const m2 = marks.find(mark => mark.label === '天启三年') ?? marks[marks.length - 1]
  const next = JSON.stringify({
    version: 1,
    axis: 'time',
    marks,
    items: [
      { id: 'e1', title: '纪元开端', from: marks[0].id },
      { id: 'e2', title: '源码新增事件', from: m2.id },
    ],
  }, null, 2) + '\n'
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(next)
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).items.length, { timeout: 10_000 }).toBe(2)
  await page.getByRole('button', { name: '应用并返回画布' }).click()
  await expect(page.locator('.tl-canvas')).toBeVisible()
  await expect(item('源码新增事件')).toBeVisible()
})

test('TL-10: 应用内写入触发热刷新（画布条目同步）', async () => {
  await openFromData(TL_REL)
  await expect(page.locator('.tl-canvas')).toBeVisible()
  const external = JSON.stringify({
    version: 1,
    axis: 'chapter',
    items: [
      { id: 'e1', title: '早朝改', time: '清晨', chapter: 1 },
      { id: 'e2', title: '夜宴', time: '戌时', chapter: 3, endChapter: 4 },
      { id: 'e3', title: '外部热刷新事件', chapter: 6 },
    ],
  }, null, 2) + '\n'
  // 走应用内写入通道（版本仓库广播 AGENT_FILE_CHANGE），等价 AI/用户在其他入口的落盘
  await page.evaluate(async content => {
    const api = (window as unknown as { inkmind: { editor: { writeFile: (data: { filePath: string; content: string }) => Promise<unknown> } } }).inkmind
    await api.editor.writeFile({ filePath: '资料库/主线.tl', content })
  }, external)
  await expect.poll(() => item('外部热刷新事件').count(), { timeout: 10_000 }).toBeGreaterThan(0)
  await expect(page.locator('.timeline-editor')).toContainText('外部热刷新事件')
})

test('TL-11: 视图切换是纯读法——不写盘、两族锚点各自落位（倒叙双锚条目）', async () => {
  await openFromData(DUAL_TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  // 章节视图：仅刻度锚点的条目在该视图下未定位 → 停靠条一条
  await expect(item('当朝早朝')).toBeVisible()
  await expect(item('灭门之夜')).toBeVisible()
  await expect(page.locator('.tl-dock-chip')).toHaveCount(1)
  await expect(page.locator('.tl-dock-chip')).toHaveText('远古预言')
  // 双锚条目（倒叙）：主徽标是章节锚点，次级徽标给出编年锚点
  await expect(item('灭门之夜').locator('.tl-badge:not(.tl-badge-sub)')).toHaveText('第30章')
  await expect(item('灭门之夜').locator('.tl-badge-sub')).toHaveText('洪武元年')
  const before = await readFile(join(cwd, DUAL_TL_REL), 'utf-8')
  // 切到编年视图：纯读法——不写盘（磁盘逐字节不变）
  await page.locator('.timeline-view-switch').getByRole('button', { name: '编年视图' }).click()
  await expect(item('灭门之夜')).toBeVisible()
  await expect(item('远古预言')).toBeVisible()
  await expect(item('当朝早朝')).toHaveCount(0)
  await expect(page.locator('.tl-dock-chip')).toHaveCount(1)
  await expect(page.locator('.tl-dock-chip')).toHaveText('当朝早朝')
  // 编年视图下双锚条目的次级徽标是章节锚点（可点跳章纲）
  await expect(item('灭门之夜').locator('.tl-badge-sub')).toHaveText('第30章')
  await expect(item('灭门之夜').locator('.tl-badge-sub')).toHaveClass(/is-clickable/)
  expect(await readFile(join(cwd, DUAL_TL_REL), 'utf-8')).toBe(before)
  // 磁盘上的两族锚点原样保留（未被视图切换改写）
  const parsed = await readTimeline(DUAL_TL_REL)
  const dual = parsed.items.find(entry => entry.title === '灭门之夜')
  expect(dual?.chapter).toBe(30)
  expect(dual?.from).toBe('m1')
  // 切回章节视图：锚点原样恢复
  await page.locator('.timeline-view-switch').getByRole('button', { name: '章节视图' }).click()
  await expect(item('灭门之夜')).toBeVisible()
  await expect(page.locator('.tl-dock-chip')).toHaveCount(1)
  await expect(page.locator('.tl-dock-chip')).toHaveText('远古预言')
})

test('TL-13: 检查器两族锚点同屏——章节视图下补刻度锚点即成倒叙双锚条目', async () => {
  await openFromData(DUAL_TL_REL)
  await expect(item('当朝早朝')).toBeVisible()
  await item('当朝早朝').click()
  const inspector = page.locator('.timeline-inspector')
  // 两族锚点同屏：章号输入框与刻度下拉都在（补另一族锚点不必先切视图）
  await expect(inspector.locator('.timeline-field', { hasText: '起始章号' }).locator('input')).toBeVisible()
  await expect(inspector.locator('.timeline-field', { hasText: '起始刻度' }).locator('select')).toBeVisible()
  // 补编年锚点 → 落盘为双锚条目；当前视图仍是章节视图，条目留在第 2 章
  await inspector.locator('.timeline-field', { hasText: '起始刻度' }).locator('select').selectOption({ label: '天启三年' })
  await expect.poll(async () => (await readTimeline(DUAL_TL_REL)).items.find(entry => entry.title === '当朝早朝')?.from, { timeout: 10_000 }).toBe('m2')
  await expect(item('当朝早朝').locator('.tl-badge-sub')).toHaveText('天启三年')
  await expect.poll(async () => (await readTimeline(DUAL_TL_REL)).items.find(entry => entry.title === '当朝早朝')?.chapter, { timeout: 10_000 }).toBe(2)
  // 切到编年视图：该条目按刻度落位，章节锚点原样保留
  await page.locator('.timeline-view-switch').getByRole('button', { name: '编年视图' }).click()
  await expect(item('当朝早朝')).toBeVisible()
  await expect(item('当朝早朝').locator('.tl-badge-sub')).toHaveText('第2章')
  await expect.poll(async () => (await readTimeline(DUAL_TL_REL)).items.find(entry => entry.title === '当朝早朝')?.chapter, { timeout: 10_000 }).toBe(2)
  // 复位：清掉补的刻度锚点并切回章节视图（保持后续用例基线）
  await page.locator('.timeline-view-switch').getByRole('button', { name: '章节视图' }).click()
  await item('当朝早朝').click()
  await inspector.locator('.timeline-field', { hasText: '起始刻度' }).locator('select').selectOption({ label: '（未定位）' })
  await expect.poll(async () => (await readTimeline(DUAL_TL_REL)).items.find(entry => entry.title === '当朝早朝')?.from ?? null, { timeout: 10_000 }).toBeNull()
})

test('TL-12: 竖轴形态——沿轴拖拽改刻度（方向随朝向转置）、单独滚轮上下滚动、Ctrl+滚轮缩放', async () => {
  await openFromData(TL_REL)
  const target = page.locator('.tl-item[data-item-id="e1"]')
  await expect(target).toBeVisible()
  await page.locator('.timeline-orientation-switch').getByRole('button', { name: '竖轴' }).click()
  await expect(page.locator('.tl-canvas')).toHaveClass(/is-vertical/)
  const before = (await readTimeline(TL_REL)).items.find(entry => entry.id === 'e1')?.chapter ?? 1

  // 沿轴向下拖一格 = 往后一章（横轴是横向拖，竖轴方向随朝向转置）
  // 拖拽落在标题行上：竖轴条目的锚点徽标独占一行且按设计不启动拖拽（它是「跳章纲」入口）
  const title = target.locator('.tl-item-title')
  const box = (await title.boundingBox())!
  const slot = await slotWidth()
  const centerX = box!.x + box!.width / 2
  const centerY = box!.y + box!.height / 2
  await page.mouse.move(centerX, centerY)
  await page.mouse.down()
  await page.mouse.move(centerX, centerY + 4, { steps: 2 })
  await page.mouse.move(centerX, centerY + slot, { steps: 10 })
  await page.mouse.up()
  await expect.poll(async () => (await readTimeline(TL_REL)).items.find(entry => entry.id === 'e1')?.chapter, { timeout: 10_000 }).toBe(before + 1)

  // 单独滚轮 = 上下滚动（不缩放）；Ctrl+滚轮 = 缩放
  const canvas = page.locator('.tl-canvas')
  const canvasBox = (await canvas.boundingBox())!
  const zoomBefore = await page.locator('.timeline-zoom-level').innerText()
  await page.mouse.move(canvasBox!.x + canvasBox!.width / 2, canvasBox!.y + 120)
  await page.mouse.wheel(0, 200)
  await expect.poll(() => canvas.evaluate(element => element.scrollTop), { timeout: 5_000 }).toBeGreaterThan(0)
  expect(await page.locator('.timeline-zoom-level').innerText()).toBe(zoomBefore)
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, -120)
  await page.keyboard.up('Control')
  await expect.poll(() => slotWidth()).toBeGreaterThan(slot)
})

test('TL-14: 源码面改 axis（文件声明的默认视图）→ 视图随之切换', async () => {
  await openFromData(TIME_TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  await expect(page.locator('.timeline-view-switch').getByRole('button', { name: '编年视图' })).toHaveAttribute('aria-pressed', 'true')
  // 源码面把 axis 改成 chapter（文件声明的默认视图）→ 落盘后视图随之切换
  await page.getByRole('button', { name: '源码' }).click()
  await page.locator('.json-source-editor .cm-content').click()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(JSON.stringify({
    version: 1,
    axis: 'chapter',
    marks: [{ id: 'm1', label: '天启元年' }],
    items: [{ id: 'e1', title: '纪元开端', chapter: 4 }],
  }, null, 2))
  await expect.poll(async () => (await readTimeline(TIME_TL_REL)).axis, { timeout: 10_000 }).toBe('chapter')
  await page.getByRole('button', { name: '应用并返回画布' }).click()
  await expect(page.locator('.timeline-view-switch').getByRole('button', { name: '章节视图' })).toHaveAttribute('aria-pressed', 'true')
  await expect(item('纪元开端')).toBeVisible()
})
