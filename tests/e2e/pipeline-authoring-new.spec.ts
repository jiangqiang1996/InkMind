/**
 * 编排页从零编排 + 出厂模板增量补齐（专项 E2E）。
 *
 * 钉的用户报出的缺陷：编排页的「添加任务 / 添加循环 / 添加分组」按钮点不动。
 * 真因不是按钮失效，而是零流水线时编排页压根没有区块树可挂——三个新增按钮连同它们所在的
 * 工具栏都不存在（编排页只剩一句空态说明），而建流水线的唯一入口「从模板创建」无法从零起手
 * （空白骨架模板只建书不建流水线）。本组用例钉三条：
 *   1. 零流水线时编排页给出可操作的空态（新建空白流水线 / 从模板创建两个真入口）；
 *   2. 新建出的空白流水线带空区块树，三个新增按钮可点、点击后区块真的出现；
 *   3. 空区块树是合法的编排中间态：主进程读回得到零区块的流水线（不会「失效即消失」）。
 *
 * 第二组钉出厂模板增量：应用升级新增的出厂模板不会自动进入既有工作空间的模板文件
 * （种子时的旧副本），「恢复出厂模板」是全量覆盖（会连用户自建模板一起没），
 * 故增量走「补齐出厂模板」这条只做加法的通道。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let session: ElectronSession
let workspace: Page
let novelId = ''

interface PipelineRow { id: string, name: string, blocks: Array<{ kind: string }> }
interface TemplateRow { id: string, name: string }

test.beforeAll(async () => {
  session = await launchElectronSession('pipeline-authoring-new')
  const novelName = `从零编排-${Date.now()}`
  // 空白骨架模板：只建书不建流水线 —— 编排页从零流水线起步的起点
  await createNovelViaUI(session.page, novelName, { templateId: 'template-blank-skeleton' })
  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  workspace = await opening
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  novelId = await workspace.evaluate(() => {
    const matched = location.hash.match(/\/novel\/(.+)/)
    return matched ? decodeURIComponent(matched[1]) : ''
  })
  expect(novelId).not.toBe('')
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

/** 打开流水线抽屉并切到编排页 */
async function openAuthoring(): Promise<ReturnType<Page['locator']>> {
  const panel = workspace.locator('section[aria-label="流水线工坊"]')
  if (!(await panel.isVisible().catch(() => false))) {
    await workspace.locator('.topbar-btn[title="流水线"]').click()
  }
  await expect(panel).toBeVisible()
  await panel.getByRole('tab', { name: '编排' }).click()
  return panel
}

const listPipelines = (): Promise<PipelineRow[]> =>
  workspace.evaluate(async (payload) => window.inkmind.pipeline.list(payload), { novelId })
    .then(result => result.pipelines as PipelineRow[])

test('零流水线时编排页给出可操作空态，新建后三个新增按钮可点且区块真的出现', async () => {
  const panel = await openAuthoring()

  // 起点：这本书一条流水线都没有（空白骨架模板只建书）
  expect(await listPipelines()).toEqual([])

  // 空态必须给出真入口，而不是一句无从落地的说明
  const empty = panel.locator('.pipeline-authoring-empty')
  await expect(empty).toBeVisible()
  await expect(empty).toContainText('还没有流水线')
  await empty.getByRole('button', { name: '新建流水线' }).click()

  // 新建出的流水线：空区块树（零区块），左侧列表与编排页都出现
  await expect(panel.locator('.pipeline-authoring-entry')).toHaveCount(1)
  const pipelines = await listPipelines()
  expect(pipelines).toHaveLength(1)
  expect(pipelines[0].blocks).toEqual([])

  // 三个新增按钮此刻存在且可点（此前零流水线时它们连同工具栏都不存在）
  const editor = panel.locator('.pipeline-authoring-entry').first().locator('.block-tree')
  const toolbar = editor.locator('.block-tree-toolbar').first()
  await expect(toolbar.getByRole('button', { name: '添加任务' })).toBeVisible()
  await toolbar.getByRole('button', { name: '添加任务' }).click()
  await expect(editor.locator('.block-card[data-block-kind="task"]')).toHaveCount(1)
  await toolbar.getByRole('button', { name: '添加循环' }).click()
  await expect(editor.locator('.block-card[data-block-kind="loop"]')).toHaveCount(1)
  await toolbar.getByRole('button', { name: '添加分组' }).click()
  await expect(editor.locator('.block-card[data-block-kind="group"]')).toHaveCount(1)

  // 目标未填的中间态不落盘（宿主校验），但空区块树本身是合法的：读回仍是零区块的流水线
  expect((await listPipelines())[0].blocks).toEqual([])

  // 删掉循环与分组（它们各自带一个空目标的子任务，整树仍不合法），只留一个任务
  const confirmDelete = async (): Promise<void> => {
    const bubble = panel.page().locator('.n-popover').filter({ hasText: '删除后该区块' }).last()
    await expect(bubble).toBeVisible()
    await bubble.getByRole('button', { name: '确认' }).click()
  }
  await editor.locator('.block-card[data-block-kind="loop"]').first()
    .locator('button[aria-label="删除区块"]').click()
  await confirmDelete()
  await editor.locator('.block-card[data-block-kind="group"]').first()
    .locator('button[aria-label="删除区块"]').click()
  await confirmDelete()
  await expect(editor.locator('.block-card')).toHaveCount(1)

  // 补齐目标后自动落盘
  const taskCard = editor.locator('.block-card[data-block-kind="task"]').first()
  await taskCard.locator('.block-field').filter({ hasText: '目标' }).locator('textarea')
    .fill('从热榜取该题材前三本，下载到资料库逐本拆解')
  await expect.poll(async () => (await listPipelines())[0].blocks.length).toBeGreaterThan(0)

  expect(session.consoleErrors).toEqual([])
})

test('出厂模板增量：模板管理给出补齐入口，补齐只加不改（用户自建模板不动）', async () => {
  const panel = await openAuthoring()
  // 把工作空间模板档案改回「旧副本」形态：删掉新出厂模板，只留一条用户自建模板
  const templateFile = join(session.workspaceRoot, '.inkmind', 'pipeline-templates.json')
  const current = JSON.parse(await readFile(templateFile, 'utf-8')) as { templates: TemplateRow[] }
  const kept = current.templates.filter(template => template.id === 'template-long-form')
  await mkdir(dirname(templateFile), { recursive: true })
  await writeFile(templateFile, JSON.stringify({
    templates: [...kept, { id: 'my-own-template', name: '我自建的模板', description: '', blocks: [] }],
  }), 'utf-8')

  // 模板管理打开时按磁盘事实重读清单（面板粘滞挂载，不重读就看不到出厂差集）
  await panel.getByRole('button', { name: '管理模板' }).click()
  const manager = workspace.getByRole('dialog', { name: '流水线模板' })
  await expect(manager).toBeVisible()

  // 出厂新模板缺失时给出补齐入口
  const gap = manager.locator('.template-manager-gap')
  await expect(gap).toBeVisible()
  await gap.getByRole('button', { name: '补齐出厂模板' }).click()
  await expect(workspace.locator('.n-message').filter({ hasText: '已补齐' }).last()).toBeVisible({ timeout: 10_000 })

  // 补齐后：出厂模板回来了，用户自建模板原样在
  const merged = JSON.parse(await readFile(templateFile, 'utf-8')) as { templates: TemplateRow[] }
  expect(merged.templates.some(template => template.id === 'template-genre-hotlist-teardown')).toBe(true)
  expect(merged.templates.some(template => template.id === 'template-genre-research-input')).toBe(true)
  expect(merged.templates.some(template => template.id === 'my-own-template')).toBe(true)

  expect(session.consoleErrors).toEqual([])
})
