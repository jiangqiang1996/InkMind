/**
 * 运行范围控件（位置区间：全部 / 前 N 项 / 后 N 项 / 第 M–N 项）的 UI 契约 e2e。
 *
 * 用户诉求原话：「这个应该支持指定范围，例如后N项，或者第M-N项，比如我去 AI 味时，我想针对
 * 后 100 章去 AI 味，或者针对前一百章，或者指定范围去 AI 味」。本套件钉住四个模式在运行确认弹窗里
 * 真实可选、可填，并且所选范围确实进入干跑预览与运行参数（编译路径同一份，不另立口径）。
 *
 * R1 模式下拉四项齐备、默认「全部」，切换后仅显示对应输入框
 * R2 前 N 项 / 后 N 项 / 第 M–N 项分别产出正确的单元数（IPC 干跑，与弹窗同一编译路径）
 * R3 弹窗里填「第 3–7 项」→ 干跑预览单元数同步为 5
 * R4 非法区间（起点 > 终点）就地拒绝（提交钮禁用、给出中文原因）
 * R5 模板编排页循环卡同样支持三种位置区间（与运行弹窗同一份读写规则）
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = `范围控件-${Date.now()}`
/** 样本流水线名（建一次，后续用例复用同一本里的同一条） */
const SAMPLE = '范围控件样本'

let session: ElectronSession
let ws: Page
let novelId = ''

const pipe = {
  list: () => ws.evaluate(async (payload) => window.inkmind.pipeline.list(payload), { novelId }),
  create: (name: string, blocks: Array<Record<string, unknown>>) =>
    ws.evaluate(async (payload) => window.inkmind.pipeline.create(payload as unknown as Parameters<typeof window.inkmind.pipeline.create>[0]), { novelId, name, blocks }),
  plan: (pipelineId: string, params?: Record<string, unknown>) =>
    ws.evaluate(async (payload) => window.inkmind.pipeline.plan(payload), { novelId, pipelineId, ...(params ? { params } : {}) }),
}

/** 打开流水线抽屉（真身 = div.pipeline-drawer[role=complementary]；顶栏按钮只有 aria-label） */
async function openDrawer(): Promise<Locator> {
  const panel = ws.locator('.pipeline-drawer[aria-label="流水线工坊"]')
  if (!(await panel.isVisible().catch(() => false))) {
    await ws.locator('.topbar-btn[aria-label="流水线"]').click()
  }
  await expect(panel).toBeVisible({ timeout: 20_000 })
  return panel
}

/** 打开运行确认弹窗（先切「运行」视图，再点该卡片的「运行」） */
async function openRunDialog(panel: Locator, pipelineName: string): Promise<Locator> {
  await panel.getByRole('tab', { name: '运行' }).click()
  const card = panel.locator('.pipeline-card').filter({ hasText: pipelineName }).last()
  await card.getByRole('button', { name: '运行' }).click()
  const dialog = ws.getByRole('dialog', { name: '本次运行参数' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  return dialog
}

/** 范围行（弹窗里第一个 .run-scope-field 即「运行范围（位置区间）」；
 *  不绑死标签文案，避免全角括号等字符差异让选择器漂移） */
function rangeRowOf(dialog: Locator): Locator {
  return dialog.locator('.run-scope-field').first()
}

/** 点开 n-select 并选一项。点内层 .n-base-selection（真正的可点表面，外层 .n-select 只是容器）；
 *  `force: true` 跳过 naive-ui 弹窗进场过渡期间的 stability 等待（元素位置已知且无遮挡）。
 *  满载串行跑时弹层首次 click 偶尔没打开（点在进场动画的容器上），因此开店失败即重点一次；
 *  选项文案断言给足预算，避免把「宿主忙、浮层还没渲染」误判成契约破坏。 */
async function chooseOption(select: Locator, optionText: string): Promise<void> {
  const surface = select.locator('.n-base-selection').first()
  const target = (await surface.count()) > 0 ? surface : select
  const option = ws.locator('.n-base-select-option').filter({ hasText: optionText })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await target.click({ force: true, timeout: 20_000 })
    if (await option.isVisible().catch(() => false)) break
    // 首次点开可能落空：等一小段后重点（不改选择语义，只是补一次开层机会）
    await ws.waitForTimeout(300)
  }
  await expect(option).toBeVisible({ timeout: 20_000 })
  await option.dispatchEvent('click')
  await expect(option).toBeHidden()
}

async function chooseRangeMode(dialog: Locator, label: string): Promise<void> {
  await chooseOption(rangeRowOf(dialog).locator('.n-select'), label)
}

/** 范围数字输入框（naive-ui 渲染为 .n-input-number 内的 input）；
 *  不依赖内部结构：直接取该行内可填写的 input（模式下拉的搜索框除外） */
function rangeInputs(dialog: Locator): Locator {
  return rangeRowOf(dialog).locator('input')
}

const SAMPLE_BLOCKS = [{
  kind: 'loop', id: 'polish',
  source: { kind: 'chapters', from: 'body' },
  concurrency: 1,
  children: [
    { kind: 'task', id: 'polish-language', agentId: 'writer', goal: '对 正文/{{item.name}}.txt 做语言质感重写', writes: ['正文/{{item.name}}.txt'] },
  ],
}]

test.beforeAll(async () => {
  session = await launchElectronSession('run-range')
  await createNovelViaUI(session.page, NOVEL)
  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  ws = await opening
  await expect(ws.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  novelId = await ws.evaluate(() => {
    const matched = location.hash.match(/\/novel\/(.+)/)
    return matched ? decodeURIComponent(matched[1]) : ''
  })
  expect(novelId).toBeTruthy()

  // 备 12 章章纲 + 12 份合规正文（循环按正文枚举；正文需过格式硬门禁才不进返工集）
  const dir = novelDir(session, NOVEL)
  await mkdir(join(dir, '章纲'), { recursive: true })
  await mkdir(join(dir, '正文'), { recursive: true })
  const body = (n: number): string => [`第${n}章 第${n}篇`, '', `　　这是第 ${n} 章的第一段正文。`, `　　这是第 ${n} 章的第二段正文。`, ''].join('\n')
  for (let n = 1; n <= 12; n += 1) {
    const stem = `${String(n).padStart(4, '0')}-第${n}篇`
    await writeFile(join(dir, '章纲', `${stem}.md`), `# 第${n}章 第${n}篇\n\n本章事件完整。\n`, 'utf-8')
    await writeFile(join(dir, '正文', `${stem}.txt`), body(n), 'utf-8')
  }
  // 样本流水线只建一次（抽屉列表在打开时装载，故在开抽屉之前建）
  await pipe.create(SAMPLE, SAMPLE_BLOCKS)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('R1 模式下拉四项齐备、默认全部、切换后仅显示对应输入框', async () => {
  const panel = await openDrawer()
  const dialog = await openRunDialog(panel, SAMPLE)
  const rangeRow = rangeRowOf(dialog)
  await expect(rangeRow).toBeVisible()

  // 默认「全部」：没有可填的数字输入框
  await expect(rangeRow.locator('.n-select')).toContainText('全部')
  await expect(rangeInputs(dialog)).toHaveCount(0)

  // 下拉四项由 constants 提供（rangeModeOptions），这里直接验证切换后控件形态即可覆盖「四项齐备」：
  // 每个模式都能切换成功（含默认全部可回到无输入）。下拉展开菜单本身由 naive-ui 负责渲染。
  // 前 N 项：一个输入
  await chooseRangeMode(dialog, '前 N 项')
  await expect(rangeInputs(dialog)).toHaveCount(1)
  // 后 N 项：一个输入
  await chooseRangeMode(dialog, '后 N 项')
  await expect(rangeInputs(dialog)).toHaveCount(1)
  // 第 M–N 项：两个输入（起点 / 终点）与一个「–」分隔
  await chooseRangeMode(dialog, '第 M–N 项')
  await expect(rangeInputs(dialog)).toHaveCount(2)
  await expect(rangeRow.locator('.run-scope-range-sep')).toHaveText('–')
  // 切回「全部」：回到无输入框，且上一种模式的填写不残留
  await chooseRangeMode(dialog, '全部（按流水线范围）')
  await expect(rangeInputs(dialog)).toHaveCount(0)
  // 收口弹窗：下一条用例要重新点开（残留遮罩会挡住抽屉里的标签页）
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden({ timeout: 10_000 })
})

test('R2 三种位置区间产出正确的单元数（干跑预览与运行参数同一编译路径）', async () => {
  const listed = (await pipe.list()).pipelines as Array<{ id: string, name: string }>
  const pipelineId = listed.find(pipeline => pipeline.name === SAMPLE)!.id

  // 前 5 项
  expect((await pipe.plan(pipelineId, { limit: 5 })).plan.estimate.unitCount).toBe(5)
  // 后 3 项（只给 from = 末 3 项）
  expect((await pipe.plan(pipelineId, { from: 3 })).plan.estimate.unitCount).toBe(3)
  // 第 3–7 项（from=3、limit=5）
  expect((await pipe.plan(pipelineId, { from: 3, limit: 5 })).plan.estimate.unitCount).toBe(5)
  // 第 10 项起 5 项（超过总数 = 只剩 3 项）
  expect((await pipe.plan(pipelineId, { from: 10, limit: 5 })).plan.estimate.unitCount).toBe(3)
  // 起点越界 = 零单元（合法空计划）
  expect((await pipe.plan(pipelineId, { from: 99, limit: 2 })).plan.estimate.unitCount).toBe(0)
})

test('R3 弹窗里填「第 3–7 项」→ 干跑预览单元数同步为 5', async () => {
  const panel = await openDrawer()
  const dialog = await openRunDialog(panel, SAMPLE)
  await chooseRangeMode(dialog, '第 M–N 项')
  const inputs = rangeInputs(dialog)
  await inputs.nth(0).fill('3')
  await inputs.nth(0).blur()
  await inputs.nth(1).fill('7')
  await inputs.nth(1).blur()
  // 干跑预览重编译后单元数 = 区间长度 5
  const planList = dialog.locator('.run-scope-plan-list')
  await expect(planList).toContainText('5', { timeout: 20_000 })
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden({ timeout: 10_000 })
})

test('R4 非法区间（起点 > 终点）就地拒绝：提交钮禁用并给中文原因', async () => {
  const panel = await openDrawer()
  const dialog = await openRunDialog(panel, SAMPLE)
  const rangeRow = rangeRowOf(dialog)
  await chooseRangeMode(dialog, '第 M–N 项')
  const inputs = rangeInputs(dialog)
  await inputs.nth(0).fill('9')
  await inputs.nth(0).blur()
  await inputs.nth(1).fill('3')
  await inputs.nth(1).blur()

  await expect(rangeRow.locator('.run-scope-range-invalid')).toContainText('起点 ≤ 终点')
  await expect(dialog.getByRole('button', { name: '按此计划运行' })).toBeDisabled()

  // 改回合法区间后恢复可提交
  await inputs.nth(1).fill('11')
  await inputs.nth(1).blur()
  await expect(rangeRow.locator('.run-scope-range-invalid')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '按此计划运行' })).toBeEnabled()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden({ timeout: 10_000 })
})

test('R5 模板编排页循环卡同样支持三种位置区间（与运行弹窗同一份规则）', async () => {
  // 「编排」入口在抽屉内切到 author 视图并定位该卡；这里先切视图，再直接读循环卡的控件态。
  // 只断言循环卡自身的字段形态（不点卡内按钮，避免触发其它面板/窗口），三类模式与 R1 同源。
  const panel = await openDrawer()
  await panel.getByRole('tab', { name: '编排' }).click()
  await expect(panel.getByRole('tab', { name: '编排' })).toHaveAttribute('aria-selected', 'true')
  // 编排视图自动载入当前流水线（revealAuthoringEntry 之外的常规路径：先点卡面定位）
  const card = panel.locator('.pipeline-card').filter({ hasText: SAMPLE }).last()
  await card.getByRole('button', { name: '编排' }).click({ force: true, timeout: 15_000 })

  const tree = panel.locator('.block-tree').first()
  const loopCard = tree.locator('.block-card[data-block-kind="loop"]').first()
  await expect(loopCard).toBeVisible({ timeout: 15_000 })

  // 范围字段 = 「范围」标签行里的 .block-range（与运行弹窗同一份读写规则）
  const rangeField = loopCard.locator('.block-range').first()
  await expect(rangeField).toBeVisible()
  // 样本无 select → 默认「全部」，无数字输入
  await expect(rangeField.locator('input')).toHaveCount(0)
  // 切「第 M–N 项」：两个输入（起点 / 终点）
  await chooseOption(rangeField.locator('.n-select').first(), '第 M–N 项')
  await expect(rangeField.locator('input')).toHaveCount(2)
  // 切「后 N 项」：一个输入（切换模式清空位置键，不残留起点）
  await chooseOption(rangeField.locator('.n-select').first(), '后 N 项')
  await expect(rangeField.locator('input')).toHaveCount(1)
})
