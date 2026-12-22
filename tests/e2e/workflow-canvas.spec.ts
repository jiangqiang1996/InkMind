/**
 * 工作流画布 E2E：模板库 / 节点库 / 属性编辑 / 自动保存 / 快捷键 / 校验 / 运行历史与尝试详情。
 *
 * 不依赖模型：运行历史由磁盘运行记录夹具驱动，验证 UI 读取与详情弹窗链路。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir as resolveNovelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS + 120_000)

const NOVEL_NAME = `工作流画布验收-${Date.now()}`
const TEMPLATE_WORKFLOW = '短篇模板验收'
const BLANK_WORKFLOW = '空白画布验收'
let session: ElectronSession
let workspace: Page

async function openStudio(page: Page): Promise<void> {
  const studio = page.locator('[data-testid="workflow-studio"]')
  if (!(await studio.isVisible().catch(() => false))) {
    await page.locator('.topbar-btn[aria-label="工作流"]').click()
  }
  await expect(studio).toBeVisible({ timeout: 20_000 })
}

function novelPath(): string {
  return resolveNovelDir(session, NOVEL_NAME)
}

async function readWorkflowFiles(): Promise<Array<Record<string, any>>> {
  const dir = join(novelPath(), '.inkmind', 'workflows')
  const fs = await import('node:fs/promises')
  const files = (await fs.readdir(dir).catch(() => [])).filter(name => name.endsWith('.json'))
  return await Promise.all(files.map(async name => JSON.parse(await fs.readFile(join(dir, name), 'utf-8')) as Record<string, any>))
}

async function savedWorkflow(name: string): Promise<Record<string, any> | undefined> {
  return (await readWorkflowFiles()).find(file => file.name === name)
}

/** 以原生 HTML5 拖放把节点库预设拖到画布指定位置（点击只选中、不添加）。 */
async function dragPresetToCanvas(presetId: string, position: { x: number; y: number }): Promise<void> {
  const studio = workspace.locator('[data-testid="workflow-studio"]')
  const palette = studio.locator(`[data-testid="workflow-palette-${presetId}"]`)
  const canvas = studio.locator('[data-testid="workflow-canvas"]')
  const box = await canvas.boundingBox()
  if (!box) throw new Error('工作流画布不可见')
  const dataTransfer = await workspace.evaluateHandle(() => new DataTransfer())
  await palette.dispatchEvent('dragstart', { dataTransfer })
  const point = { clientX: box.x + position.x, clientY: box.y + position.y }
  await canvas.dispatchEvent('dragover', { dataTransfer, ...point })
  await canvas.dispatchEvent('drop', { dataTransfer, ...point })
}

async function createWorkflow(name: string, templateTestId: string): Promise<void> {
  const studio = workspace.locator('[data-testid="workflow-studio"]')
  await studio.locator('[data-testid="workflow-create"]').click()
  const dialog = workspace.locator('.n-modal').filter({ hasText: '新建工作流' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.locator(`[data-testid="${templateTestId}"]`).click()
  await dialog.locator('[data-testid="workflow-create-name"]').fill(name)
  await dialog.locator('[data-testid="workflow-create-confirm"]').click()
  await expect(dialog).toBeHidden({ timeout: 15_000 })
  await expect(studio.locator('[data-testid="workflow-item"]').filter({ hasText: name })).toBeVisible({ timeout: 15_000 })
}

test.beforeAll(async () => {
  session = await launchElectronSession('workflow-canvas')
  await createNovelViaUI(session.page, NOVEL_NAME)
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('WF-1 模板库：小说短/中/长篇可选，选中短篇模板生成完整可编辑图并自动保存', async () => {
  await openStudio(workspace)
  const studio = workspace.locator('[data-testid="workflow-studio"]')
  await expect(studio).toContainText('还没有工作流')

  await studio.locator('[data-testid="workflow-create"]').click()
  const dialog = workspace.locator('.n-modal').filter({ hasText: '新建工作流' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  const templateList = dialog.locator('[data-testid="workflow-template-list"]')
  await expect(templateList.locator('[data-testid="workflow-template-blank"]')).toBeVisible()
  await expect(templateList.locator('[data-testid="workflow-template-novel-short"]')).toBeVisible()
  await expect(templateList.locator('[data-testid="workflow-template-novel-medium"]')).toBeVisible()
  await expect(templateList.locator('[data-testid="workflow-template-novel-long"]')).toBeVisible()
  // 小说项目不出现剧本模板
  await expect(templateList.locator('[data-testid="workflow-template-screenplay-full"]')).toHaveCount(0)
  await templateList.locator('[data-testid="workflow-template-novel-short"]').click()
  await dialog.locator('[data-testid="workflow-create-name"]').fill(TEMPLATE_WORKFLOW)
  await dialog.locator('[data-testid="workflow-create-confirm"]').click()
  await expect(dialog).toBeHidden({ timeout: 15_000 })

  await expect.poll(async () => {
    const file = await savedWorkflow(TEMPLATE_WORKFLOW)
    return file && { schemaVersion: file.schemaVersion, name: file.name, nodes: file.graph?.nodes?.length }
  }, { timeout: 15_000 }).toEqual({ schemaVersion: 2, name: TEMPLATE_WORKFLOW, nodes: 8 })

  await expect(studio.locator('.wf-node')).toHaveCount(8, { timeout: 20_000 })
  await expect(studio.locator('.wf-node[data-node-kind="prompt"]')).toHaveCount(4)
  await expect(studio.locator('.wf-node[data-node-kind="decision"]')).toHaveCount(4)
  await expect(studio.locator('[data-testid="workflow-validation"]')).toContainText('图结构校验通过')

  const workflow = (await savedWorkflow(TEMPLATE_WORKFLOW))!
  expect(workflow.graph.nodes).toHaveLength(8)
  expect(workflow.graph.edges).toHaveLength(11)
  expect(workflow.graph.edges.filter((edge: { when: string }) => edge.when === 'pass')).toHaveLength(3)
  expect(workflow.graph.edges.filter((edge: { when: string }) => edge.when === 'fail')).toHaveLength(4)
  expect(workflow.graph.nodes.filter((node: { kind: string }) => node.kind === 'decision')).toHaveLength(4)
})

test('WF-2 空白工作流：节点库添加/属性编辑/循环项/复制粘贴/删除/撤销重做与校验保存门控', async () => {
  const studio = workspace.locator('[data-testid="workflow-studio"]')
  await createWorkflow(BLANK_WORKFLOW, 'workflow-template-blank')
  await expect(studio.locator('.wf-node')).toHaveCount(1, { timeout: 20_000 })
  await expect(studio.locator('.wf-node[data-node-kind="prompt"]')).toHaveCount(1)
  await expect(studio.locator('[data-testid="workflow-validation"]')).toContainText('图结构校验通过')

  // 修改执行节点名称与指令（合法图即时自动保存）
  await studio.locator('.wf-node[data-node-kind="prompt"]').click()
  await studio.locator('[data-testid="workflow-node-title-input"]').fill('写验收章节')
  await studio.locator('[data-testid="workflow-node-instruction-input"]').fill('按任务输入写一段验收内容')
  await expect(studio.locator('.wf-node[data-node-kind="prompt"] .wf-node-title')).toHaveText('写验收章节')
  await expect.poll(async () => {
    const saved = await savedWorkflow(BLANK_WORKFLOW)
    const node = saved?.graph?.nodes?.find((item: { kind: string }) => item.kind === 'prompt')
    return node && { title: node.title, instruction: node.instruction, outputMode: node.outputMode }
  }, { timeout: 15_000 }).toEqual({ title: '写验收章节', instruction: '按任务输入写一段验收内容', outputMode: 'readonly' })

  // 节点库：点击只选中并提示，不添加；拖到画布才添加
  await studio.locator('[data-testid="workflow-palette-novel-decision-judge"]').click()
  await expect(studio.locator('[data-testid="workflow-palette-hint"]')).toContainText('拖动到画布')
  await expect(studio.locator('.wf-node')).toHaveCount(1, { timeout: 5_000 })
  await dragPresetToCanvas('novel-decision-judge', { x: 280, y: 200 })
  await expect(studio.locator('.wf-node')).toHaveCount(2, { timeout: 15_000 })
  await expect(studio.locator('.wf-node[data-node-kind="decision"]')).toHaveCount(1)
  await studio.locator('[data-testid="workflow-decision-instruction-input"]').fill('判断正文是否满足要求')
  await expect(studio.locator('[data-testid="workflow-decision-instruction-input"]')).toHaveValue('判断正文是否满足要求')
  await dragPresetToCanvas('novel-loop-chapter', { x: 520, y: 320 })
  await expect(studio.locator('.wf-node')).toHaveCount(3, { timeout: 15_000 })
  await expect(studio.locator('.wf-node[data-node-kind="loop"]')).toHaveCount(1)
  await studio.locator('[data-testid="workflow-loop-items-input"]').fill('0001-开端\n0002-发展')
  await expect(studio.locator('.wf-node[data-node-kind="loop"]')).toContainText('2 项')
  // 未接线节点触发结构校验错误（循环节点缺循环体边 + 不可达），非法图不落盘
  await expect(studio.locator('[data-testid="workflow-validation"]')).not.toContainText('图结构校验通过')
  await expect(studio.locator('.wf-save-state')).toContainText('循环')

  // 选中判断节点：Ctrl+C / Ctrl+V 复制粘贴（先点击画布空白失焦，再派发节点点击选中）
  const blurCanvas = async (): Promise<void> => {
    await studio.locator('[data-testid="workflow-canvas"]').click({ position: { x: 4, y: 4 } })
  }
  const selectNode = async (kind: string, which: 'first' | 'last' = 'first'): Promise<void> => {
    const locator = studio.locator(`.wf-node[data-node-kind="${kind}"]`)
    const target = which === 'last' ? locator.last() : locator.first()
    await target.dispatchEvent('click', { bubbles: true })
  }
  await blurCanvas()
  await selectNode('decision')
  await workspace.keyboard.press('Control+c')
  await workspace.keyboard.press('Control+v')
  await expect(studio.locator('.wf-node')).toHaveCount(4, { timeout: 15_000 })
  await expect(studio.locator('.wf-node[data-node-kind="decision"]')).toHaveCount(2)

  // Ctrl+Z 撤销粘贴，Ctrl+Y 重做
  await workspace.keyboard.press('Control+z')
  await expect(studio.locator('.wf-node')).toHaveCount(3, { timeout: 15_000 })
  await workspace.keyboard.press('Control+y')
  await expect(studio.locator('.wf-node')).toHaveCount(4, { timeout: 15_000 })

  // 删除循环节点与两个判断节点（Delete 快捷键），回到单节点合法图后恢复自动保存
  await blurCanvas()
  await selectNode('loop')
  await workspace.keyboard.press('Delete')
  await expect(studio.locator('.wf-node')).toHaveCount(3, { timeout: 15_000 })
  await blurCanvas()
  await selectNode('decision', 'last')
  await workspace.keyboard.press('Delete')
  await expect(studio.locator('.wf-node')).toHaveCount(2, { timeout: 15_000 })
  await blurCanvas()
  await selectNode('decision')
  await workspace.keyboard.press('Delete')
  await expect(studio.locator('.wf-node')).toHaveCount(1, { timeout: 15_000 })
  await expect(studio.locator('.wf-node[data-node-kind="prompt"]')).toHaveCount(1)
  await expect(studio.locator('[data-testid="workflow-validation"]')).toContainText('图结构校验通过')
  await expect.poll(async () => await studio.locator('.wf-save-state').textContent(), { timeout: 15_000 }).toContain('已保存')
  await expect.poll(async () => (await savedWorkflow(BLANK_WORKFLOW))?.graph?.nodes?.length, { timeout: 15_000 }).toBe(1)
  const saved = (await savedWorkflow(BLANK_WORKFLOW))!
  expect(saved.graph.nodes[0]).toMatchObject({ kind: 'prompt', title: '写验收章节', instruction: '按任务输入写一段验收内容' })

  // 合法图可运行：运行输入可见、运行按钮启用
  await expect(studio.locator('[data-testid="workflow-run-input"]')).toBeVisible()
  await expect(studio.locator('[data-testid="workflow-run"]')).toBeEnabled()

  // 运行参数：添加「选题」参数并自动保存；运行前弹出参数填写对话框（取消则不启动运行）
  await studio.locator('[data-testid="workflow-parameter-add"]').click()
  await studio.locator('[data-testid="workflow-parameter-key-0"] input').fill('topic')
  await studio.locator('[data-testid="workflow-parameter-label-0"] input').fill('选题')
  await expect.poll(async () => (await savedWorkflow(BLANK_WORKFLOW))?.parameters?.[0], { timeout: 15_000 })
    .toMatchObject({ key: 'topic', label: '选题' })
  await studio.locator('[data-testid="workflow-run"]').click()
  const runParamsDialog = workspace.locator('.n-modal').filter({ hasText: '填写运行参数' })
  await expect(runParamsDialog).toBeVisible({ timeout: 10_000 })
  await expect(runParamsDialog.locator('[data-testid="workflow-run-param-topic"]')).toBeVisible()
  await runParamsDialog.getByRole('button', { name: '取消' }).click()
  await expect(runParamsDialog).toBeHidden({ timeout: 10_000 })

  // 自定义节点模板：从画布节点另存 → 出现在节点库 → 删除
  await studio.locator('.wf-node[data-node-kind="prompt"]').click()
  await studio.locator('[data-testid="workflow-node-template-save"]').click()
  const templateDialog = workspace.locator('.n-modal').filter({ hasText: '保存节点模板' })
  await expect(templateDialog).toBeVisible({ timeout: 10_000 })
  await templateDialog.locator('[data-testid="workflow-node-template-name"] input').fill('验收节点模板')
  await templateDialog.locator('[data-testid="workflow-node-template-confirm"]').click()
  await expect(templateDialog).toBeHidden({ timeout: 10_000 })
  const customRow = studio.locator('.wf-palette-row').filter({ hasText: '验收节点模板' })
  await expect(customRow).toBeVisible({ timeout: 10_000 })
  await customRow.locator('.wf-palette-remove').click()
  await workspace.locator('.n-popconfirm').getByRole('button', { name: '确认' }).click()
  await expect(customRow).toBeHidden({ timeout: 10_000 })
})

test('WF-3 运行历史与节点尝试详情弹窗（磁盘运行记录夹具）', async () => {
  const studio = workspace.locator('[data-testid="workflow-studio"]')
  const saved = (await savedWorkflow(BLANK_WORKFLOW))!
  const workflowId = String(saved.id)
  const promptNode = saved.graph.nodes.find((node: { kind: string }) => node.kind === 'prompt') as { id: string; title: string }
  const now = new Date().toISOString()
  const runId = 'run-seed-e2e'
  const runDir = join(novelPath(), '.inkmind', 'workflow-runs', runId)
  await mkdir(join(runDir, 'nodes', promptNode.id), { recursive: true })
  const configNovel = JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(session.configFile, 'utf-8'))).novels.find((n: { name: string }) => n.name === NOVEL_NAME)
  await writeFile(join(runDir, 'run.json'), JSON.stringify({
    schemaVersion: 2,
    runId,
    workflowId,
    novelId: configNovel?.id,
    workflowName: saved.name,
    status: 'completed',
    startedAt: now,
    finishedAt: now,
    entryNodeId: saved.graph.entryNodeId,
    loopStack: [],
    nodeStates: {
      [promptNode.id]: {
        nodeId: promptNode.id,
        kind: 'prompt',
        title: promptNode.title,
        status: 'completed',
        visits: [{
          visit: 1,
          status: 'completed',
          startedAt: now,
          finishedAt: now,
          attempts: [{ attempt: 1, status: 'completed', startedAt: now, finishedAt: now }],
          handoffSummary: '历史交接摘要',
        }],
      },
    },
    transitions: [],
    stats: { nodeRuns: 1, attempts: 1 },
  }), 'utf-8')
  await writeFile(join(runDir, 'nodes', promptNode.id, 'v1-a1.json'), JSON.stringify({
    runId,
    nodeId: promptNode.id,
    kind: 'prompt',
    title: promptNode.title,
    visit: 1,
    attempt: 1,
    status: 'completed',
    startedAt: now,
    finishedAt: now,
    prompt: '节点提示词正文',
    conversation: [
      { id: 'u1', role: 'user', content: '节点提示词正文', timestamp: now },
      { id: 'a1', role: 'assistant', content: '模型输出正文', timestamp: now },
    ],
    handoff: {
      nodeId: promptNode.id, nodeKind: 'prompt', title: promptNode.title, visit: 1, attempt: 1,
      settledAt: now, status: 'completed', outputSummary: '历史交接摘要', artifacts: [],
    },
    sessionKey: `wf:${runId}:${promptNode.id}:v1:a1:seed-session`,
  }), 'utf-8')

  await studio.locator('[data-testid="workflow-item"]').filter({ hasText: BLANK_WORKFLOW }).click()
  await expect(studio.locator('.wf-node')).toHaveCount(1, { timeout: 15_000 })
  await studio.locator('[data-testid="workflow-open-history"]').click()
  const runItem = studio.locator('[data-testid="workflow-run-item"]').first()
  await expect(runItem).toContainText('已完成', { timeout: 15_000 }).catch(async () => {
    await expect(runItem).toContainText('工作流运行完成', { timeout: 1_000 })
  })
  await runItem.click()
  const dialog = workspace.locator('.n-modal').filter({ hasText: saved.name })
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await expect(dialog).toContainText(promptNode.title)
  await dialog.getByRole('button', { name: /第 1 次尝试/ }).click()
  const attemptDialog = workspace.locator('.n-modal').filter({ hasText: '节点执行详情' })
  await expect(attemptDialog).toBeVisible({ timeout: 15_000 })
  await expect(attemptDialog).toContainText(`wf:${runId}:${promptNode.id}:v1:a1:seed-session`)
  await expect(attemptDialog).toContainText('节点提示词正文')
  await expect(attemptDialog).toContainText('模型输出正文')
  await attemptDialog.getByRole('button', { name: '关闭' }).click()
  await expect(attemptDialog).toBeHidden({ timeout: 10_000 })
  await workspace.keyboard.press('Escape')
  await expect(dialog).toBeHidden({ timeout: 10_000 })
})

test('WF-4 关闭重开画布保持已保存节点与属性', async () => {
  const studio = workspace.locator('[data-testid="workflow-studio"]')
  await studio.locator('button[aria-label="关闭工作流画布"]').click()
  await expect(studio).toBeHidden({ timeout: 10_000 })
  await openStudio(workspace)
  await studio.locator('[data-testid="workflow-item"]').filter({ hasText: BLANK_WORKFLOW }).click()
  await expect(studio.locator('.wf-node')).toHaveCount(1, { timeout: 20_000 })
  await expect(studio.locator('.wf-node[data-node-kind="prompt"] .wf-node-title')).toHaveText('写验收章节')
  await studio.locator('.wf-node[data-node-kind="prompt"]').click()
  await expect(studio.locator('[data-testid="workflow-node-instruction-input"]')).toHaveValue('按任务输入写一段验收内容')
})
