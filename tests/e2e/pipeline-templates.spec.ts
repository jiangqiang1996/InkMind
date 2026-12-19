/**
 * 流水线模板与参数 e2e（补 pipeline.spec.ts 门禁之外的用户可见面）。
 *
 *  T1 建书选模板：选「长篇」建书 → 落盘流水线的区块与模板逐字一致（区块全量保真）；
 *     选「空白骨架」建书 → 只建书不建流水线（零区块模板不产半成品）。
 *  T2 面板从模板创建：中短篇 / 超短篇两款出厂模板经「从模板创建」选择器实例化并逐字保真；
 *     空白骨架不进选择器（跑不出东西的模板不给建）。
 *  T3 自定义模板：经模板管理器新建含「循环（手动枚举 + 范围）+ 任务（目标 / 代理 / 产出）+
 *     分组（并发）」的模板，保存后逐项落盘断言；就地编辑（同 id 原位替换）复核；再经选择器
 *     从该模板创建流水线，区块与模板逐字一致，模板范围（前 N 项 + 仅缺失）成为运行默认值。
 *  T4 运行参数：干跑预览按模板范围出数；运行弹窗「前 N 项 / 筛选」覆盖模板值（改数据不改代码）；
 *     编译期硬拒绝（工作项撞键）在预览里以中文原因可见；任务输入随运行记录落盘。
 *  T5 另存为模板：流水线编辑器反向保存为模板，落盘区块与流水线逐字一致。
 *
 * 全程离线：工作空间不配任何模型供应商。T4 的启动运行只为钉「任务输入 → 运行记录 params」这条
 * 落盘链路——单元因「未绑定模型」必然快速失败，断言只取参数与终态，不依赖任何模型行为。
 */
import { expect, test, type Locator, type Page } from '@playwright/test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const LONG_NOVEL = `长篇模板-${Date.now()}`
const BLANK_NOVEL = `空白模板-${Date.now()}`
const CUSTOM_NAME = '参数全量模板'
const CUSTOM_NAME_EDITED = '参数全量模板·改'
const COLLIDE_PIPELINE = '撞键验证'
const TASK_INPUT = '只写第一场，务必加雨'

/** 区块 / 模板 / 流水线在盘上的 JSON 形态（e2e 只做结构断言，类型就地声明） */
type Json = Record<string, unknown>
interface TemplateJson { id: string, name: string, description: string, kind?: string, blocks: Json[] }
interface PipelineJson { id: string, name: string, description?: string, blocks: Json[] }
interface RunJson {
  runId: string
  pipelineId: string
  status: string
  finishedAt?: string
  params?: { input?: string }
}
interface PlanUnitJson { key: string, item?: { label?: string } }

let session: ElectronSession
let ws: Page
let novelId = ''

const pipe = {
  list: () => ws.evaluate(async (payload) => window.inkmind.pipeline.list(payload), { novelId }),
  plan: (pipelineId: string, params?: Record<string, unknown>) =>
    ws.evaluate(async (payload) => window.inkmind.pipeline.plan(payload), { novelId, pipelineId, ...(params ? { params } : {}) }),
  runs: () => ws.evaluate(async (payload) => window.inkmind.pipeline.runs(payload), { novelId }),
  abort: (runId: string) => ws.evaluate(async (payload) => window.inkmind.pipeline.abort(payload), { novelId, runId }),
}

/** 工作空间模板全集（经模板 IPC 读取，读侧与面板同一份归一化结果） */
async function workspaceTemplates(): Promise<TemplateJson[]> {
  const result = await ws.evaluate(async () => window.inkmind.pipeline.templates())
  return result.templates as unknown as TemplateJson[]
}

/** 小说盘上的流水线定义文件（`.inkmind/pipelines/*.json`；目录可能不存在） */
async function pipelineRecordsOnDisk(novelName: string): Promise<PipelineJson[]> {
  const dir = join(novelDir(session, novelName), '.inkmind', 'pipelines')
  const entries = await readdir(dir).catch(() => [] as string[])
  const records: PipelineJson[] = []
  for (const entry of entries.filter(name => name.endsWith('.json'))) {
    records.push(JSON.parse(await readFile(join(dir, entry), 'utf-8')) as PipelineJson)
  }
  return records
}

async function readTemplatesFile(): Promise<{ templates: TemplateJson[] }> {
  return JSON.parse(await readFile(join(session.workspaceRoot, '.inkmind', 'pipeline-templates.json'), 'utf-8')) as { templates: TemplateJson[] }
}

/** 打开流水线抽屉（已开即幂等） */
async function openDrawer(): Promise<Locator> {
  const panel = ws.locator('section[aria-label="流水线工坊"]')
  if (!(await panel.isVisible().catch(() => false))) {
    await ws.locator('.topbar-btn[title="流水线"]').click()
  }
  await expect(panel).toBeVisible()
  return panel
}

/** 区块卡片内按标签定位字段（标签是字段行里的 <span>，filter 命中行后取控件） */
function field(card: Locator, label: string): Locator {
  return card.locator('.block-field').filter({ hasText: label })
}

/** 点开 n-select 并选一项；选完等浮层退场，避免下一个下拉被两批选项同时命中。
 *  用 dispatchEvent 而不是物理点击：下拉浮层在嵌套区块编辑器的工具栏之下会被拦截命中
 *  （模态卡片内的层叠关系），事件派发直达选项元素即可触发组件自身的 click 处理。
 *  传 `force` 时跳过 stability 等待（弹窗进场动画期间元素被判 unstable）。
 *  满载串行跑时首次点开偶尔落空（点在进场动画的容器上），故未开层即补点一次。 */
async function chooseOption(select: Locator, optionText: string, force = false): Promise<void> {
  const option = ws.locator('.n-base-select-option').filter({ hasText: optionText })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await select.click(force ? { force: true, timeout: 20_000 } : undefined)
    if (await option.isVisible().catch(() => false)) break
    await ws.waitForTimeout(300)
  }
  await expect(option).toBeVisible({ timeout: 20_000 })
  await option.dispatchEvent('click')
  await expect(option).toBeHidden()
}

/** 轮询运行记录直到谓词命中（列表 IPC 已叠加引擎内存态） */
async function waitForRun(predicate: (run: RunJson) => boolean, timeoutMs = 120_000): Promise<RunJson> {
  const started = Date.now()
  for (;;) {
    const runs = (await pipe.runs()).runs as RunJson[]
    const found = runs.find(predicate)
    if (found) return found
    if (Date.now() - started > timeoutMs) throw new Error('等待运行记录超时')
    await new Promise(resolve => setTimeout(resolve, 300))
  }
}

test.beforeAll(async () => {
  session = await launchElectronSession('pipeline-templates')
  // T1 前置：一本选长篇（非空模板应实例化）、一本选空白骨架（零区块模板只建书）
  await createNovelViaUI(session.page, LONG_NOVEL, { templateId: 'template-long-form' })
  await createNovelViaUI(session.page, BLANK_NOVEL, { templateId: 'template-blank-skeleton' })
  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: LONG_NOVEL }).getByRole('button', { name: '打开' }).click()
  ws = await opening
  await expect(ws.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  novelId = await ws.evaluate(() => {
    const matched = location.hash.match(/\/novel\/(.+)/)
    return matched ? decodeURIComponent(matched[1]) : ''
  })
  expect(novelId, '工作台窗口的 hash 未给出小说 id').toBeTruthy()
  // T4 前置：工作项撞键流水线（PLAN 编译期硬拒绝）。经原始 IPC 落盘必须在面板首次装载前，
  // 否则渲染层 store 的 pipelines 列表不含它、面板里没有卡片可点
  await ws.evaluate(async (payload) => window.inkmind.pipeline.create(payload as Parameters<typeof window.inkmind.pipeline.create>[0]), {
    novelId,
    name: COLLIDE_PIPELINE,
    blocks: [{
      kind: 'loop',
      id: 'collide-loop',
      source: { kind: 'items', items: ['甲 乙', '甲-乙'] },
      concurrency: 1,
      children: [{ kind: 'task', id: 'collide-task', agentId: 'writer', goal: '写一条记录', writes: ['资料库/记录.md'] }],
    }],
  })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('T1 建书选模板：长篇实例化逐字保真、空白骨架只建书', async () => {
  const templates = await workspaceTemplates()
  const long = templates.find(template => template.id === 'template-long-form')
  expect(long, '出厂长篇模板应随工作空间种子交付').toBeTruthy()

  const records = (await pipelineRecordsOnDisk(LONG_NOVEL)).filter(record => record.name === LONG_NOVEL)
  expect(records).toHaveLength(1)
  expect(records[0].name).toBe(LONG_NOVEL)
  expect(records[0].description).toBe(long!.description)
  // 区块全量保真：区块树逐字比对（循环来源 / 范围 / 产出声明等全部参数都在里面）
  expect(records[0].blocks).toEqual(long!.blocks)

  expect(await pipelineRecordsOnDisk(BLANK_NOVEL)).toEqual([])
})

test('T2 面板从模板创建：中短篇 / 超短篇实例化保真，空白骨架不进选择器', async () => {
  const panel = await openDrawer()
  const templates = await workspaceTemplates()
  const cases = [
    { name: '中短篇', id: 'template-mid-length' },
    { name: '超短篇', id: 'template-ultra-short' },
  ] as const
  for (const item of cases) {
    await panel.getByRole('button', { name: '从模板创建' }).click()
    const picker = ws.getByRole('dialog', { name: '从模板创建' })
    await expect(picker).toBeVisible()
    // 零区块模板（空白骨架）跑不出任何单元，不进选择器
    await expect(picker.locator('.template-card').filter({ hasText: '空白骨架' })).toHaveCount(0)
    // 选中 → 确认（与建书弹窗同一交互：卡面不挂动作钮，确认收在底部按钮）
    // 按卡片文本开头的模板名匹配：说明文本可能提到其它模板名（如「开篇三章」说明含「中短篇」），
    // 用整卡 hasText 子串会一次命中两张卡（strict mode 失败）。
    await picker.locator('.template-card').filter({ hasText: new RegExp(`^\\s*${item.name}`) }).click()
    await picker.getByRole('button', { name: '创建流水线' }).click()
    await expect(ws.locator('.n-message').filter({ hasText: '已从模板创建' }).last()).toBeVisible({ timeout: 10_000 })
    await expect(picker).toBeHidden()

    const created = (await pipe.list()).pipelines.find(pipeline => pipeline.name.startsWith(item.name))
    expect(created, `应能从「${item.name}」模板创建流水线`).toBeTruthy()
    expect(created!.blocks).toEqual(templates.find(template => template.id === item.id)!.blocks)
  }
})

test('T3a 自定义模板：UI 新建新模型模板、逐项落盘、同 id 原位编辑', async () => {
  const panel = await openDrawer()
  await panel.getByRole('button', { name: '管理模板' }).click()
  const manager = ws.getByRole('dialog', { name: '流水线模板' })
  await expect(manager).toBeVisible()
  for (const name of ['长篇', '中短篇', '超短篇', '续写缺失章节', '空白骨架']) {
    // 按条目名（strong）精确匹配：描述文案会互相引用档位名，整卡 hasText 会命中多张卡
    await expect(
      manager.locator('.template-manager-item').filter({ has: ws.locator('strong', { hasText: name }) })
    ).toHaveCount(1)
  }

  await manager.getByRole('button', { name: '新建模板' }).click()
  const editor = ws.getByRole('dialog', { name: '模板编辑器' })
  await expect(editor).toBeVisible()
  const customId = `template-custom-${Date.now().toString(36)}`
  await editor.locator('.template-editor-field').filter({ hasText: '模板 ID' }).locator('input').fill(customId)
  await editor.locator('.template-editor-field').filter({ hasText: '名称' }).locator('input').fill(CUSTOM_NAME)

  // 新建模板复用既有 ID 必须就地拒绝且禁用保存，不能把编辑语义（同 ID 覆盖）带进新建。
  const saveButton = editor.getByRole('button', { name: '保存', exact: true })
  const beforeDuplicate = await readTemplatesFile()
  await editor.locator('.template-editor-field').filter({ hasText: '模板 ID' }).locator('input').fill('template-long-form')
  await expect(editor.getByRole('alert')).toContainText('模板 ID 已存在')
  await expect(saveButton).toBeDisabled()
  await saveButton.dispatchEvent('click')
  await expect(editor).toBeVisible()
  expect(await readTemplatesFile()).toEqual(beforeDuplicate)
  await editor.locator('.template-editor-field').filter({ hasText: '模板 ID' }).locator('input').fill(customId)
  await expect(saveButton).toBeEnabled()

  // 循环：手动枚举 + 范围（仅缺失 + 前 2 项）；子块默认带一个任务
  await editor.locator('.block-tree').first().getByRole('button', { name: '添加循环' }).first().click()
  const loopCard = editor.locator('.block-card[data-block-kind="loop"]').first()
  await chooseOption(field(loopCard, '重复对象').locator('.n-select'), '手动列出的每一项')
  await field(loopCard, '枚举项').locator('textarea').fill('第一场\n第二场\n第三场')
  // 范围字段是「位置区间模式 + 数量 + 筛选」三件套：先选模式与筛选值，再填「前 2 项」
  await chooseOption(field(loopCard, '范围').locator('.n-select.block-range-mode'), '前 N 项', true)
  await chooseOption(field(loopCard, '范围').locator('.n-select.block-range-only'), '仅缺失的项', true)
  const limitInput = field(loopCard, '范围').locator('input[placeholder="前 N / 后 N 的 N"]')
  await limitInput.fill('2')
  await limitInput.blur()

  // 循环内任务：新模型只有目标 / 代理 / 产出文件三个字段
  const loopItem = editor.locator('.block-tree-item:has(.block-card[data-block-kind="loop"])').first()
  const loopTask = loopItem.locator('.block-card[data-block-kind="task"]').first()
  await expect(field(loopTask, '目标').locator('textarea')).toHaveAttribute('placeholder', /写清要做什么/)
  await expect(field(loopTask, '目标').locator('.block-field-hint')).toContainText('硬门禁')
  const variables = loopTask.locator('.instruction-variables-tip')
  await expect(variables).toContainText('{{item.name}}')
  await field(loopTask, '目标').locator('textarea').fill('为「{{item.name}}」写一条测试记录。')
  await field(loopTask, '产出文件').locator('textarea').fill('记录/{{item.name}}.md')

  // 分组：并发执行
  await editor.locator('.block-tree').first().getByRole('button', { name: '添加分组' }).first().click()
  const groupCard = editor.locator('.block-card[data-block-kind="group"]').first()
  await chooseOption(field(groupCard, '执行方式').locator('.n-select'), '并发执行')
  const groupItem = editor.locator('.block-tree-item:has(.block-card[data-block-kind="group"])').first()
  await field(groupItem.locator('.block-card[data-block-kind="task"]').first(), '目标').locator('textarea').fill('整理记录目录。')

  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expect(ws.locator('.n-message').filter({ hasText: '模板已保存' }).last()).toBeVisible({ timeout: 10_000 })
  await expect(editor).toBeHidden()

  // 新模型落盘形态：没有 label / instruction / reads / checks / keeps / onFailure / gate / budgets
  const file = await readTemplatesFile()
  const rawCustom = file.templates.find(template => template.id === customId)
  expect(rawCustom, '新建模板应全量落盘').toBeTruthy()
  expect(JSON.stringify(rawCustom!.blocks)).not.toMatch(/"(label|instruction|reads|checks|keeps|onFailure|gate|budgets|auditOnly)"/)
  const custom = (await workspaceTemplates()).find(template => template.id === customId)
  expect(custom?.blocks).toHaveLength(2)
  expect(custom!.blocks[0]).toMatchObject({
    kind: 'loop',
    source: { kind: 'items', items: ['第一场', '第二场', '第三场'] },
    select: { only: 'missing', limit: 2 },
    concurrency: 1,
  })
  const loopChild = (custom!.blocks[0] as { children: Json[] }).children[0]
  expect(loopChild).toMatchObject({
    kind: 'task',
    goal: '为「{{item.name}}」写一条测试记录。',
    agentId: 'writer',
    writes: ['记录/{{item.name}}.md'],
  })
  expect(custom!.blocks[1]).toMatchObject({ kind: 'group', mode: 'parallel' })

  // 编辑：同 id 原位替换，区块原样保留
  await manager.locator('.template-manager-item').filter({ hasText: CUSTOM_NAME }).getByRole('button', { name: '编辑' }).click()
  const editorAgain = ws.getByRole('dialog', { name: '模板编辑器' })
  await expect(editorAgain).toBeVisible()
  await editorAgain.locator('.template-editor-field').filter({ hasText: '名称' }).locator('input').fill(CUSTOM_NAME_EDITED)
  await editorAgain.getByRole('button', { name: '保存', exact: true }).click()
  await expect(ws.locator('.n-message').filter({ hasText: '模板已保存' }).last()).toBeVisible({ timeout: 10_000 })
  await expect(editorAgain).toBeHidden()
  const edited = (await readTemplatesFile()).templates.find(template => template.name === CUSTOM_NAME_EDITED)
  expect(edited?.id).toBe(custom!.id)
  expect(edited?.blocks).toEqual(custom!.blocks)

  await ws.keyboard.press('Escape')
  await expect(manager).toBeHidden()
})

test('T3b 从自定义模板创建流水线：区块逐字一致，模板范围成为默认值', async () => {
  const panel = await openDrawer()
  await panel.getByRole('button', { name: '从模板创建' }).click()
  const picker = ws.getByRole('dialog', { name: '从模板创建' })
  await expect(picker).toBeVisible()
  await picker.locator('.template-card').filter({ hasText: CUSTOM_NAME_EDITED }).click()
  await picker.getByRole('button', { name: '创建流水线' }).click()
  await expect(ws.locator('.n-message').filter({ hasText: '已从模板创建' }).last()).toBeVisible({ timeout: 10_000 })
  await expect(picker).toBeHidden()

  const template = (await workspaceTemplates()).find(item => item.name === CUSTOM_NAME_EDITED)
  expect(template, '编辑后的模板应可从模板清单读取').toBeTruthy()
  const created = (await pipe.list()).pipelines.find(pipeline => pipeline.name.startsWith(CUSTOM_NAME_EDITED))
  expect(created, '应从自定义模板创建出流水线').toBeTruthy()
  expect(created!.blocks).toEqual(template!.blocks)

  // 模板范围（前 2 项 + 仅缺失）是运行默认值：2 个循环项 + 1 个分组单元
  const defaultPlan = await pipe.plan(created!.id)
  const labelsOf = (plan: { plan: { units: PlanUnitJson[] } }): string[] =>
    plan.plan.units.map(unit => unit.item?.label ?? '(单次)')
  expect(labelsOf(defaultPlan)).toEqual(['第一场', '第二场', '(单次)'])
  // 运行参数覆盖模板值：改数据不改代码
  expect(labelsOf(await pipe.plan(created!.id, { limit: 1 }))).toEqual(['第一场', '(单次)'])
  // 产物（记录/*.md）全缺失：only=missing 不缩范围，模板 limit 仍生效
  expect(labelsOf(await pipe.plan(created!.id, { only: 'missing' }))).toEqual(['第一场', '第二场', '(单次)'])
})

test('T4 运行参数：干跑预览随范围覆盖出数、编译拒绝可见、任务输入落盘', async () => {
  const panel = await openDrawer()
  const created = (await pipe.list()).pipelines.find(pipeline => pipeline.name.startsWith(CUSTOM_NAME_EDITED))
  expect(created).toBeTruthy()
  const card = panel.locator('.pipeline-card').filter({ hasText: created!.name })
  await card.getByRole('button', { name: '运行' }).click()
  const dialog = ws.getByRole('dialog', { name: '本次运行参数' })
  await expect(dialog).toBeVisible()
  // 每个运行参数都有含义说明；可用变量一行提示列出占位符
  await expect(dialog.locator('.run-scope-hint').filter({ hasText: '位置区间' })).toBeVisible()
  await expect(dialog.locator('.run-scope-hint').filter({ hasText: '仅缺失的项' })).toBeVisible()
  await expect(dialog.locator('.run-scope-hint').filter({ hasText: '{{input}}' })).toBeVisible()
  await expect(dialog.locator('.instruction-variables-tip')).toContainText('{{input}}')
  const unitCount = dialog.locator('.run-scope-plan-list').locator('div').filter({ hasText: '单元数' }).locator('dd')

  // 干跑预览：模板默认（前 2 项 + 仅缺失）→ 3 个单元
  await dialog.getByRole('button', { name: '重新编译' }).click()
  await expect(unitCount).toHaveText('3')
  // 运行范围切到「前 N 项」并填 1，覆盖模板 limit：1 个循环项 + 1 个分组单元 = 2
  const rangeField = dialog.locator('.run-scope-field').filter({ hasText: '运行范围（位置区间）' })
  await chooseOption(rangeField.locator('.n-select'), '前 N 项')
  await rangeField.locator('input').fill('1')
  await rangeField.locator('input').blur()
  await expect(unitCount).toHaveText('2')
  // 筛选「仅缺失的项」：产物都缺失，范围不变
  await chooseOption(dialog.locator('.run-scope-field').filter({ hasText: '运行范围（筛选）' }).locator('.n-select'), '仅缺失的项')
  await expect(unitCount).toHaveText('2')

  // 任务输入 → 启动运行 → 参数随运行记录落盘（单元无模型必然失败，只断言参数与终态）
  await dialog.locator('.run-scope-field-stacked textarea').fill(TASK_INPUT)
  const runButton = dialog.getByRole('button', { name: '按此计划运行' })
  // 输入防抖期间旧预览仍在：提交钮必须禁用，等最新 input 重编译完成后才允许发 run。
  await expect(runButton).toBeDisabled()
  await expect(runButton).toBeEnabled({ timeout: 10_000 })
  await runButton.click()
  await expect(ws.locator('.n-message').filter({ hasText: '已启动流水线' }).last()).toBeVisible({ timeout: 10_000 })
  const record = await waitForRun(run => run.pipelineId === created!.id && run.params?.input === TASK_INPUT)
  await pipe.abort(record.runId).catch(() => undefined)
  const terminal = await waitForRun(run => run.runId === record.runId && Boolean(run.finishedAt))
  expect(terminal.params?.input).toBe(TASK_INPUT)

  // 已清空的任务输入不得被上一次运行的预填值复原：再次运行 → 输入框预填上次文本 → 清空后提交，
  // 落盘参数必须没有 input（旧实现把 runInputs 预填与本次参数合并，删掉的文本会被静默提交）
  await card.getByRole('button', { name: '运行' }).click()
  const secondDialog = ws.getByRole('dialog', { name: '本次运行参数' })
  await expect(secondDialog).toBeVisible()
  const secondInput = secondDialog.locator('.run-scope-field-stacked textarea')
  await expect(secondInput).toHaveValue(TASK_INPUT)
  await secondInput.fill('')
  await secondDialog.getByRole('button', { name: '按此计划运行' }).click()
  const second = await waitForRun(run => run.pipelineId === created!.id && run.runId !== record.runId)
  expect(second.params?.input, '清空的任务输入不得被预填值复原并提交').toBeUndefined()
  await pipe.abort(second.runId).catch(() => undefined)
  await waitForRun(run => run.runId === second.runId && Boolean(run.finishedAt))

  // 编译期硬拒绝（两个工作项折算成同一个单元键）在运行弹窗里以中文原因可见
  const collideCard = panel.locator('.pipeline-card').filter({ hasText: COLLIDE_PIPELINE })
  await expect(collideCard).toBeVisible()
  await collideCard.getByRole('button', { name: '运行' }).click()
  const collideDialog = ws.getByRole('dialog', { name: '本次运行参数' })
  await expect(collideDialog).toBeVisible()
  await collideDialog.getByRole('button', { name: '重新编译' }).click()
  await expect(collideDialog.locator('.n-alert').filter({ hasText: '工作项折算出同一个单元键' })).toBeVisible({ timeout: 10_000 })
  await collideDialog.getByRole('button', { name: '取消' }).click()
  await expect(collideDialog).toBeHidden()
})

test('T5 另存为模板：流水线反向保存为模板并落盘', async () => {
  const panel = await openDrawer()
  const source = (await pipe.list()).pipelines.find(pipeline => pipeline.name.startsWith(CUSTOM_NAME_EDITED))
  expect(source).toBeTruthy()
  // 编排页是流水线定义的唯一编辑面：名称、说明、区块树都在条目内就地改，
  // 「另存为模板」也在条目头部（不再有独立的「流水线编排」弹窗摊第二份区块树）
  await panel.getByRole('tab', { name: '编排' }).click()
  // 按流水线 id 定位条目：名称是输入框的值（不是文本内容），按文字匹配会落空
  const entry = panel.locator(`.pipeline-authoring-entry[data-pipeline-id="${source!.id}"]`)
  await expect(entry).toBeVisible()
  await entry.getByRole('button', { name: '另存为模板' }).click()
  await expect(ws.locator('.n-message').filter({ hasText: '已另存为模板' }).last()).toBeVisible({ timeout: 10_000 })

  const saved = (await workspaceTemplates()).find(template => template.name === source!.name)
  expect(saved, '另存为模板应落盘并从模板清单可读').toBeTruthy()
  expect(saved!.blocks).toEqual(source!.blocks)
})

test('T6 模板选择与流水线编排：选择后确认、编辑面唯一（不再弹窗摊第二份内容）', async () => {
  const panel = await openDrawer()

  // ① 模板选择器：卡面不挂动作钮，选中后由底部按钮确认（与建书弹窗同一交互）
  // 入口取左侧栏头部那枚（编排页工具条上还有一枚同名按钮，视图切换后会同时在场）
  await panel.locator('.pipeline-side-head').getByRole('button', { name: '从模板创建' }).click()
  const picker = ws.getByRole('dialog', { name: '从模板创建' })
  await expect(picker).toBeVisible()
  const confirm = picker.getByRole('button', { name: '创建流水线' })
  await expect(confirm).toBeDisabled()
  const card = picker.locator('.template-card').filter({ hasText: '续写缺失章节' })
  await expect(card).toHaveAttribute('role', 'radio')
  await expect(card).toHaveAttribute('aria-checked', 'false')
  await card.click()
  await expect(card).toHaveAttribute('aria-checked', 'true')
  await expect(confirm).toBeEnabled()
  // 过滤：按名称或说明收窄候选（只命中一套模板的关键词）
  const search = picker.getByPlaceholder('搜索模板（名称或说明）')
  await search.fill('伏笔')
  await expect(picker.locator('.template-card')).toHaveCount(1)
  await expect(picker.locator('.template-card').first()).toContainText('伏笔巡查')
  // 清空过滤 → 候选集回到「可应用模板」全集（零区块的空白骨架不进选择器）
  const applicable = (await workspaceTemplates()).filter(template =>
    template.blocks.length > 0 && (template.kind ?? 'shared') !== 'screenplay')
  await search.fill('')
  await expect(picker.locator('.template-card')).toHaveCount(applicable.length)
  await ws.keyboard.press('Escape')
  await expect(picker).toBeHidden()

  // ② 流水线编排：编辑面唯一——没有「流水线编排」弹窗，名称/说明在编排条目内就地改
  await panel.getByRole('tab', { name: '编排' }).click()
  const entry = panel.locator('.pipeline-authoring-entry').first()
  await expect(entry).toBeVisible()
  await expect(ws.getByRole('dialog', { name: '流水线编排' })).toHaveCount(0)
  // 区块树只在编排条目里出现一处（弹窗退役后不再有第二份）
  await expect(panel.locator('.pipeline-authoring-entry > .pipeline-authoring-item')).toHaveCount(await panel.locator('.pipeline-authoring-entry').count())

  // ③ 名称就地编辑 → 自动落盘；左侧列表同步显示
  const target = (await pipe.list()).pipelines[0]
  const entryOf = panel.locator(`.pipeline-authoring-entry[data-pipeline-id="${target.id}"]`)
  const renamed = `${target.name}·就地改名`
  await entryOf.locator('.pipeline-authoring-name input').fill(renamed)
  await expect.poll(async () => (await pipe.list()).pipelines.find(item => item.id === target.id)?.name).toBe(renamed)
  await expect(panel.locator('.pipeline-card').filter({ hasText: renamed })).toBeVisible()
  // 改回去：后续用例仍按原名定位
  await entryOf.locator('.pipeline-authoring-name input').fill(target.name)
  await expect.poll(async () => (await pipe.list()).pipelines.find(item => item.id === target.id)?.name).toBe(target.name)
})
