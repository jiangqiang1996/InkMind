/**
 * 画布滚轮口径 e2e（思维导图 / 角色关系图 / 时间轴三张画布）：
 * 1. Ctrl+滚轮 = 缩放（锚点在光标处），单独滚轮 = 只滚动不缩放；
 * 2. 时间轴：横轴形态单独滚轮左右滚动，竖轴形态单独滚轮上下滚动；
 * 3. 时间轴竖轴形态：同一刻度的事件按列排开、条目标题完整可见
 *    （修掉「只剩一排重复日期徽标、标题被挤没」的显示问题）；
 * 4. 思维导图：平移有边界（到边即停，不把整张图滚出视口），内容溢出时出现可拖拽的滚动条。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'
import { collapseVersionDrawer, openWorkspaceFile } from './helpers/editor-nav'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = '画布滚轮验证'
const MIND_REL = '资料库/导图.mind'
const BIG_MIND_REL = '资料库/大图.mind'
const TL_REL = '资料库/时间轴.tl'
const CARD_DIR = '设计/角色设计'
const REL_REL = `${CARD_DIR}/关系图.rel`

const MIND_CONTENT = JSON.stringify({
  version: 1,
  title: '故事根',
  children: [
    { title: '起', children: [{ title: '甲一' }] },
    { title: '承' },
  ],
}, null, 2) + '\n'

/** 大图：4 层 × 16 个分支，100% 时横纵都远超视口（验证平移边界与滚动条） */
const BIG_MIND_CONTENT = JSON.stringify({
  version: 1,
  title: '地理空间总图',
  children: Array.from({ length: 16 }, (_, index) => ({
    title: `区域${index + 1}：商路、关隘与驻防体系的地理分布`,
    children: [{
      title: `区域${index + 1}甲：河港、驿站与沿线据点的归属与驻守`,
      children: [{ title: `区域${index + 1}甲一：具体街巷与码头的位置和势力范围` }],
    }],
  })),
}, null, 2) + '\n'

/** 30 个刻度（画布宽于视口，横向可滚）+ 同一刻度挂两个事件（复刻「同刻度多事件」的排布） */
const MARKS = Array.from({ length: 30 }, (_, index) => ({ id: `m${index + 1}`, label: `第${index + 1}刻` }))
const TL_CONTENT = JSON.stringify({
  version: 1,
  axis: 'time',
  marks: MARKS,
  items: [
    { id: 'e1', title: '甲事件', time: '第一刻', from: 'm1' },
    { id: 'e2', title: '乙事件', time: '第一刻', from: 'm1' },
    { id: 'e3', title: '丙事件', time: '第二刻', from: 'm2' },
  ],
}, null, 2) + '\n'

const CARD_A = ['---', 'id: card-a', 'name: 甲角色', 'role: 主角', 'layout: { x: 160, y: 140 }', '---', '甲。', ''].join('\n')
const CARD_B = ['---', 'id: card-b', 'name: 乙角色', 'role: 配角', 'layout: { x: 420, y: 300 }', '---', '乙。', ''].join('\n')

let session: ElectronSession
let page: Page
let cwd = ''

test.beforeAll(async () => {
  session = await launchElectronSession('canvas-wheel-zoom')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, '资料库'), { recursive: true })
  await mkdir(join(cwd, CARD_DIR), { recursive: true })
  await writeFile(join(cwd, MIND_REL), MIND_CONTENT, 'utf-8')
  await writeFile(join(cwd, BIG_MIND_REL), BIG_MIND_CONTENT, 'utf-8')
  await writeFile(join(cwd, TL_REL), TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, REL_REL), '{\n  "version": 1\n}\n', 'utf-8')
  await writeFile(join(cwd, `${CARD_DIR}/甲角色.md`), CARD_A, 'utf-8')
  await writeFile(join(cwd, `${CARD_DIR}/乙角色.md`), CARD_B, 'utf-8')

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
  await collapseVersionDrawer(page)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

// ── 工具 ──

/** 在页面坐标上滚轮（按住 Control 即缩放口径） */
async function wheel(page: Page, x: number, y: number, deltaY: number, options: { ctrl?: boolean; times?: number } = {}): Promise<void> {
  await page.mouse.move(x, y)
  if (options.ctrl) await page.keyboard.down('Control')
  for (let i = 0; i < (options.times ?? 1); i++) await page.mouse.wheel(0, deltaY)
  if (options.ctrl) await page.keyboard.up('Control')
}

/** 元素计算变换（matrix(...)） */
async function transformOf(page: Page, selector: string): Promise<string> {
  return page.locator(selector).first().evaluate(element => getComputedStyle(element).transform)
}

/** matrix 里的缩放比 */
function scaleOf(matrix: string): number {
  const matched = /matrix\(([-\d.e]+)/.exec(matrix)
  return matched ? Number(matched[1]) : 1
}

/** matrix 里的纵向平移（matrix(a, b, c, d, tx, ty) 的第六项） */
function translateYOf(matrix: string): number {
  const matched = /matrix\(([^)]+)\)/.exec(matrix)
  if (!matched) return 0
  const parts = matched[1].split(',').map(part => Number(part.trim()))
  return Number.isFinite(parts[5]) ? parts[5] : 0
}

/** matrix 里的横向平移（matrix(a, b, c, d, tx, ty) 的第五项） */
function translateXOf(matrix: string): number {
  const matched = /matrix\(([^)]+)\)/.exec(matrix)
  if (!matched) return 0
  const parts = matched[1].split(',').map(part => Number(part.trim()))
  return Number.isFinite(parts[4]) ? parts[4] : 0
}

/** 时间轴槽长（px）：读画布轨道上的权威 CSS 变量 */
async function slotWidth(page: Page): Promise<number> {
  const raw = await page.locator('.tl-ruler').evaluate(element => getComputedStyle(element).getPropertyValue('--tl-slot-w'))
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) && value > 0 ? value : 96
}

/** 元素计算字号（px） */
async function fontSizeOf(page: Page, selector: string): Promise<number> {
  const raw = await page.locator(selector).first().evaluate(element => getComputedStyle(element).fontSize)
  return Number.parseFloat(raw)
}

/** 朝向切换（视图态按文件记忆，用例间必须显式归位） */
async function ensureOrientation(page: Page, target: 'horizontal' | 'vertical'): Promise<void> {
  const button = page.getByRole('button', { name: target === 'vertical' ? '竖轴' : '横轴' })
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click()
  const canvas = page.locator('.tl-canvas')
  if (target === 'vertical') await expect(canvas).toHaveClass(/is-vertical/)
  else await expect(canvas).not.toHaveClass(/is-vertical/)
}

// ── 用例 ──

test('CW-01 思维导图：Ctrl+滚轮缩放、单独滚轮上下平移（不缩放）', async () => {
  await openWorkspaceFile(page, MIND_REL)
  await expect(page.locator('.mindmap-canvas')).toBeVisible()
  const box = (await page.locator('.mindmap-canvas').boundingBox())!
  const scaleBefore = scaleOf(await transformOf(page, '.mindmap-canvas svg > g'))

  // Ctrl+滚轮：缩放（读数与画布变换同步变化）
  await wheel(page, box.x + box.width / 2, box.y + box.height / 2, -120, { ctrl: true })
  await expect.poll(async () => scaleOf(await transformOf(page, '.mindmap-canvas svg > g'))).toBeGreaterThan(scaleBefore)
  await expect(page.locator('.mindmap-zoom-level')).not.toHaveText(`${Math.round(scaleBefore * 100)}%`)

  // 单独滚轮：上下平移，纵向位移变化、缩放读数不变
  const zoomedScale = scaleOf(await transformOf(page, '.mindmap-canvas svg > g'))
  const translateBefore = translateYOf(await transformOf(page, '.mindmap-canvas svg > g'))
  await wheel(page, box.x + box.width / 2, box.y + box.height / 2, 150)
  await expect.poll(async () => translateYOf(await transformOf(page, '.mindmap-canvas svg > g'))).not.toBe(translateBefore)
  expect(scaleOf(await transformOf(page, '.mindmap-canvas svg > g'))).toBeCloseTo(zoomedScale, 3)

  // 缩到可读下限即停：60%，再滚不再变小（按钮同步置灰）
  await wheel(page, box.x + box.width / 2, box.y + box.height / 2, 400, { ctrl: true, times: 8 })
  await expect(page.locator('.mindmap-zoom-level')).toHaveText('60%')
  await expect.poll(async () => scaleOf(await transformOf(page, '.mindmap-canvas svg > g'))).toBeCloseTo(0.6, 2)
  await expect(page.locator('.mindmap-zoom-btn[aria-label="缩小"]')).toBeDisabled()
  await wheel(page, box.x + box.width / 2, box.y + box.height / 2, 400, { ctrl: true, times: 2 })
  expect(scaleOf(await transformOf(page, '.mindmap-canvas svg > g'))).toBeCloseTo(0.6, 2)
})

test('CW-02 角色关系图：Ctrl+滚轮缩放、单独滚轮上下平移（不缩放）', async () => {
  await openWorkspaceFile(page, REL_REL)
  await expect(page.locator('.cgraph-canvas-wrap')).toBeVisible()
  const box = (await page.locator('.cgraph-canvas-wrap').boundingBox())!
  // Vue Flow 的视口变换落在 transformationpane 上（读数与它同源）
  const scaleBefore = scaleOf(await transformOf(page, '.vue-flow__transformationpane'))

  await wheel(page, box.x + 160, box.y + 160, -120, { ctrl: true })
  await expect.poll(async () => scaleOf(await transformOf(page, '.vue-flow__transformationpane'))).toBeGreaterThan(scaleBefore)
  await expect(page.locator('.cgraph-zoom-level')).not.toHaveText(`${Math.round(scaleBefore * 100)}%`)

  const zoomedScale = scaleOf(await transformOf(page, '.vue-flow__transformationpane'))
  const translateBefore = translateYOf(await transformOf(page, '.vue-flow__transformationpane'))
  await wheel(page, box.x + 160, box.y + 160, 150)
  await expect.poll(async () => translateYOf(await transformOf(page, '.vue-flow__transformationpane'))).not.toBe(translateBefore)
  expect(scaleOf(await transformOf(page, '.vue-flow__transformationpane'))).toBeCloseTo(zoomedScale, 3)

  // 缩到可读下限即停：60%（Vue Flow min-zoom 同步钳制），再滚不再变小
  await wheel(page, box.x + 160, box.y + 160, 400, { ctrl: true, times: 8 })
  await expect(page.locator('.cgraph-zoom-level')).toHaveText('60%')
  await expect.poll(async () => scaleOf(await transformOf(page, '.vue-flow__transformationpane'))).toBeCloseTo(0.6, 2)
  await expect(page.locator('.cgraph-zoom button[aria-label="缩小"]')).toBeDisabled()
  await wheel(page, box.x + 160, box.y + 160, 400, { ctrl: true, times: 2 })
  expect(scaleOf(await transformOf(page, '.vue-flow__transformationpane'))).toBeCloseTo(0.6, 2)
})

test('CW-03 时间轴（横轴）：单独滚轮左右滚动、Ctrl+滚轮缩放', async () => {
  await openWorkspaceFile(page, TL_REL)
  const canvas = page.locator('.tl-canvas')
  await expect(canvas).toBeVisible()
  await ensureOrientation(page, 'horizontal')
  const box = (await canvas.boundingBox())!

  // 单独滚轮：左右滚动（scrollLeft 变化），缩放读数不变
  const zoomLabel = page.locator('.timeline-zoom-level')
  const zoomBefore = await zoomLabel.innerText()
  await wheel(page, box.x + box.width / 2, box.y + 60, 200)
  await expect.poll(() => canvas.evaluate(element => element.scrollLeft)).toBeGreaterThan(0)
  expect(await zoomLabel.innerText()).toBe(zoomBefore)

  // Ctrl+滚轮：缩放（槽长与读数同步变化）
  const slotBefore = await slotWidth(page)
  const titleFontBefore = await fontSizeOf(page, '.tl-item-title')
  const rulerFontBefore = await fontSizeOf(page, '.tl-slot-label')
  await wheel(page, box.x + box.width / 2, box.y + 60, -120, { ctrl: true })
  await expect.poll(() => slotWidth(page)).toBeGreaterThan(slotBefore)
  await expect(zoomLabel).not.toHaveText(zoomBefore)

  // 整张图缩放 = 字号同步放大（不是只拉宽间距）
  await expect.poll(() => fontSizeOf(page, '.tl-item-title')).toBeGreaterThan(titleFontBefore)
  await expect.poll(() => fontSizeOf(page, '.tl-slot-label')).toBeGreaterThan(rulerFontBefore)

  // 缩到 50% 即停：字号停在可读下限（≥10px），刻度尺仍可见，次级信息让位给标题
  await wheel(page, box.x + box.width / 2, box.y + 60, 400, { ctrl: true, times: 8 })
  await expect(zoomLabel).toHaveText('50%')
  await expect.poll(() => slotWidth(page)).toBeCloseTo(70, 0)
  expect(await fontSizeOf(page, '.tl-item-title'), '缩小后标题字号不得低于可读下限').toBeGreaterThanOrEqual(10)
  expect(await fontSizeOf(page, '.tl-slot-label'), '缩小后刻度字号不得低于可读下限').toBeGreaterThanOrEqual(9.5)
  await expect(page.locator('.tl-item-time').first()).toBeHidden()
  await expect(page.locator('.timeline-zoom-btn[aria-label="缩小"]')).toBeDisabled()
})

test('CW-04 时间轴（竖轴）：单独滚轮上下滚动、Ctrl+滚轮缩放、同刻度事件按列排开', async () => {
  await openWorkspaceFile(page, TL_REL)
  const canvas = page.locator('.tl-canvas')
  await expect(canvas).toBeVisible()
  await ensureOrientation(page, 'vertical')
  const box = (await canvas.boundingBox())!

  // 单独滚轮：上下滚动（scrollTop 变化），缩放读数不变
  const zoomLabel = page.locator('.timeline-zoom-level')
  const zoomBefore = await zoomLabel.innerText()
  await wheel(page, box.x + box.width / 2, box.y + 120, 200)
  await expect.poll(() => canvas.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
  expect(await zoomLabel.innerText()).toBe(zoomBefore)

  // Ctrl+滚轮：缩放
  const slotBefore = await slotWidth(page)
  await wheel(page, box.x + box.width / 2, box.y + 120, -120, { ctrl: true })
  await expect.poll(() => slotWidth(page)).toBeGreaterThan(slotBefore)
  await expect(zoomLabel).not.toHaveText(zoomBefore)

  // 同一刻度的两个事件：竖直方向同高、横向分列（横轴形态则是上下分行、左右同列）
  const first = page.locator('.tl-item').filter({ hasText: '甲事件' }).first()
  const second = page.locator('.tl-item').filter({ hasText: '乙事件' }).first()
  await expect(first).toBeVisible()
  await expect(second).toBeVisible()
  const firstBox = (await first.boundingBox())!
  const secondBox = (await second.boundingBox())!
  expect(Math.abs(firstBox.y - secondBox.y), '同一刻度的事件应落在同一水平带').toBeLessThan(4)
  expect(Math.abs(firstBox.x - secondBox.x), '同一刻度的事件应分列排开').toBeGreaterThan(20)

  // 标题完整可见（此前被锚点徽标挤成 0 宽，画布只剩一排重复日期）
  const title = first.locator('.tl-item-title')
  await expect(title).toBeVisible()
  expect((await title.boundingBox())!.width, '事件标题不该被挤没').toBeGreaterThan(40)
})

test('CW-05 思维导图：平移到边即停、滚动条随内容溢出出现并可点轨道跳转', async () => {
  // 只在本用例固定中等视口：保证「大图」在 100% 时横纵都溢出、适应画布时又能整体装下；
  // 前序用例（滚轮/时间轴/关系图）沿用宿主默认窗口，避免改变它们的缩放与滚动断言。
  await setViewport(session.app, page, { width: 1280, height: 800 })
  await openWorkspaceFile(page, BIG_MIND_REL)
  const canvas = page.locator('.mindmap-canvas')
  await expect(canvas).toBeVisible()
  // 前序用例可能把右栏 AI 面板留开：画布只剩半宽时「大图适应画布」也可能溢出。
  // 本用例验证画布自身，先收起面板再取景，避免把宿主布局状态误判成画布滚动条缺陷。
  const collapsePanel = page.locator('[data-testid="chat-panel-collapse"]')
  if (await collapsePanel.isVisible().catch(() => false)) {
    await collapsePanel.click()
    await expect(page.locator('.workspace-panel.open')).toHaveCount(0, { timeout: 5_000 })
  }
  // 窗口尺寸刚变更时布局仍在收敛：等两帧让 canvas 的 clientWidth 稳定，再显式适应一次。
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  // 前序用例可能改变编辑器/面板宽度：首开自动 fit 可能发生在布局收敛前。显式再适应一次，
  // 让取景基于稳定视口（不改用户状态：这是本用例要验证的「适应画布」路径）。
  await page.getByRole('button', { name: '适应画布' }).click()
  // 首开取景完成后内容完整可见：滚动条不出现（没有可滚的余量，不让用户以为还能滚）
  await expect.poll(async () => scaleOf(await transformOf(page, '.mindmap-canvas svg > g'))).toBeLessThan(1)
  const vertical = page.locator('.mindmap-scrollbar.is-vertical')
  const horizontal = page.locator('.mindmap-scrollbar.is-horizontal')
  await expect(vertical).toHaveClass(/is-hidden/)
  await expect(horizontal).toHaveClass(/is-hidden/)
  // fit 是 d3 过渡：整套串行负载下过渡可能比独立运行慢，等它完全收尾再点「实际大小」，
  // 否则在途 fit 会把缩放回写成适应倍率。
  await page.waitForTimeout(700)

  // 100%：大图横纵都溢出 → 两条滚动条出现
  await page.getByRole('button', { name: '实际大小' }).click()
  await expect.poll(async () => scaleOf(await transformOf(page, '.mindmap-canvas svg > g'))).toBeCloseTo(1, 2)
  await expect(vertical).not.toHaveClass(/is-hidden/)
  await expect(horizontal).not.toHaveClass(/is-hidden/)

  const box = (await canvas.boundingBox())!
  // 滚轮滚到底后停住：再滚不再移动（不会把整张图无限滚出视口）
  await wheel(page, box.x + box.width / 2, box.y + box.height / 2, 400, { times: 12 })
  const settledY = translateYOf(await transformOf(page, '.mindmap-canvas svg > g'))
  await wheel(page, box.x + box.width / 2, box.y + box.height / 2, 400, { times: 4 })
  expect(translateYOf(await transformOf(page, '.mindmap-canvas svg > g'))).toBeCloseTo(settledY, 0)

  // 滚到底时仍能看到节点（内容边缘停在留白处，不是整张图滚走）
  const visibleNodes = await page.evaluate(() => {
    const element = document.querySelector('.mindmap-canvas')
    if (!element) return 0
    const rect = element.getBoundingClientRect()
    return Array.from(element.querySelectorAll('g.markmap-node')).filter(node => {
      const nodeBox = node.getBoundingClientRect()
      return nodeBox.bottom > rect.top && nodeBox.top < rect.bottom && nodeBox.right > rect.left && nodeBox.left < rect.right
    }).length
  })
  expect(visibleNodes, '滚到底后仍应有节点在视口内').toBeGreaterThan(0)

  // 点纵向轨道顶部：内容跳回上方（轨道点击 = 翻页，滑块同步回位）
  const vbox = (await vertical.boundingBox())!
  await page.mouse.click(vbox.x + vbox.width / 2, vbox.y + vbox.height * 0.1)
  await expect.poll(async () => translateYOf(await transformOf(page, '.mindmap-canvas svg > g'))).toBeGreaterThan(settledY)

  // 拖动滑块：内容随滑块方向移动（与轨道跳转并存的第二条通道）
  const yAfterJump = translateYOf(await transformOf(page, '.mindmap-canvas svg > g'))
  const thumbBox = (await vertical.locator('.mindmap-scrollbar-thumb').boundingBox())!
  const thumbX = thumbBox.x + thumbBox.width / 2
  const thumbY = thumbBox.y + thumbBox.height / 2
  await page.mouse.move(thumbX, thumbY)
  await page.mouse.down()
  await page.mouse.move(thumbX, thumbY + 60, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => translateYOf(await transformOf(page, '.mindmap-canvas svg > g'))).toBeLessThan(yAfterJump)

  // 点横向轨道空白段：内容横向滚动（Shift+滚轮之外的第二条通道）。
  // 滑块是宽轨道（内容占比大时滑块可覆盖 92% 落点），按滑块位置选另一侧空白段，避免单击落在滑块上。
  const xBefore = translateXOf(await transformOf(page, '.mindmap-canvas svg > g'))
  const hbox = (await horizontal.boundingBox())!
  const horizontalThumbBox = (await horizontal.locator('.mindmap-scrollbar-thumb').boundingBox())!
  const thumbOnRight = horizontalThumbBox.x + horizontalThumbBox.width / 2 > hbox.x + hbox.width / 2
  const trackClickX = thumbOnRight ? hbox.x + hbox.width * 0.1 : hbox.x + hbox.width * 0.9
  await page.mouse.click(trackClickX, hbox.y + hbox.height / 2)
  await expect.poll(async () => translateXOf(await transformOf(page, '.mindmap-canvas svg > g'))).not.toBeCloseTo(xBefore, 0)
})
