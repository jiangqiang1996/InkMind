/**
 * 工作流画布 E2E：Vue Flow 工作台建流 / 节点属性编辑 / 自动保存 / 校验 / 历史与尝试详情。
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

const NOVEL_NAME = `工作流画布验证-${Date.now()}`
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

test('WF-1 新建工作流、编辑节点属性、添加节点并自动保存校验通过', async () => {
  await openStudio(workspace)
  const studio = workspace.locator('[data-testid="workflow-studio"]')
  await expect(studio).toContainText('还没有工作流')

  await studio.getByRole('button', { name: '新建工作流' }).first().click()
  await expect(studio.locator('[data-testid="workflow-item"]')).toHaveCount(1, { timeout: 20_000 })
  await expect(studio.locator('.wf-node')).toHaveCount(2, { timeout: 20_000 })
  await expect(studio.locator('.wf-node[data-node-kind="prompt"]')).toHaveCount(1)
  await expect(studio.locator('.wf-node[data-node-kind="review"]')).toHaveCount(1)
  await expect(studio.locator('[data-testid="workflow-validation"]')).toContainText('图结构校验通过')

  // 等待首次创建落盘
  await expect.poll(async () => (await readWorkflowFiles()).length, { timeout: 15_000 }).toBe(1)
  expect((await readWorkflowFiles())[0]).toMatchObject({
    schemaVersion: 1,
    name: '未命名工作流',
    graph: { nodes: expect.any(Array), edges: expect.any(Array) },
  })

  // 选中执行节点，修改名称/指令
  await studio.locator('.wf-node[data-node-kind="prompt"]').click()
  const properties = studio.locator('.wf-side-right .wf-panel-section').nth(1)
  const titleField = properties.locator('.wf-field').filter({ hasText: '名称' }).locator('input')
  await expect(titleField).toBeVisible()
  await titleField.fill('写验收章节')
  const instructionField = properties.locator('.wf-field').filter({ hasText: '节点指令' }).locator('textarea')
  await instructionField.fill('按任务输入写一段验收内容')
  await expect(studio.locator('.wf-node[data-node-kind="prompt"] .wf-node-title')).toHaveText('写验收章节')
  await expect.poll(async () => {
    const files = await readWorkflowFiles()
    return files[0]?.graph?.nodes?.find((node: { kind: string }) => node.kind === 'prompt')?.title
  }, { timeout: 15_000 }).toBe('写验收章节')

  // 添加第二对执行/审查节点，自动接在上一审查节点的通过边之后
  await studio.locator('[data-testid="workflow-add-node"]').click()
  await expect(studio.locator('.wf-node')).toHaveCount(4, { timeout: 15_000 })
  await expect(studio.locator('[data-testid="workflow-validation"]')).toContainText('图结构校验通过')
  await expect.poll(async () => {
    const files = await readWorkflowFiles()
    return files[0]?.graph?.nodes?.length
  }, { timeout: 15_000 }).toBe(4)
  const saved = (await readWorkflowFiles())[0]!
  const promptNode = saved.graph.nodes.find((node: { kind: string }) => node.kind === 'prompt')
  expect(promptNode).toMatchObject({ title: '写验收章节', instruction: '按任务输入写一段验收内容', outputMode: 'readonly' })
  expect(saved.graph.nodes.filter((node: { kind: string }) => node.kind === 'review')).toHaveLength(2)
  // 两对节点的配对边 + 各审查节点的未通过回环 + 审查1到执行2的通过边 = 5 条
  expect(saved.graph.edges).toHaveLength(5)
  expect(saved.graph.edges.filter((edge: { when: string }) => edge.when === 'pass')).toHaveLength(1)
  expect(saved.graph.edges.filter((edge: { when: string }) => edge.when === 'fail')).toHaveLength(2)
  await expect.poll(async () => await studio.locator('.wf-save-state').textContent(), { timeout: 15_000 }).toContain('已保存')

  // 运行输入可填写，运行按钮在无模型配置时仍可点击（此处不点击，避免真实调用）
  await expect(studio.locator('[data-testid="workflow-run-input"]')).toBeVisible()
  await expect(studio.locator('[data-testid="workflow-run"]')).toBeEnabled()
})

test('WF-2 运行历史与节点尝试详情弹窗（磁盘运行记录夹具）', async () => {
  const studio = workspace.locator('[data-testid="workflow-studio"]')
  const saved = (await readWorkflowFiles())[0]!
  const workflowId = String(saved.id)
  const promptNode = saved.graph.nodes.find((node: { kind: string }) => node.kind === 'prompt') as { id: string; title: string }
  const now = new Date().toISOString()
  const runId = 'run-seed-e2e'
  const runDir = join(novelPath(), '.inkmind', 'workflow-runs', runId)
  await mkdir(join(runDir, 'nodes', promptNode.id), { recursive: true })
  await writeFile(join(runDir, 'run.json'), JSON.stringify({
    schemaVersion: 1,
    runId,
    workflowId,
    novelId: JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(session.configFile, 'utf-8'))).novels.find((n: { name: string }) => n.name === NOVEL_NAME)?.id,
    workflowName: saved.name,
    status: 'completed',
    startedAt: now,
    finishedAt: now,
    entryNodeId: saved.graph.entryNodeId,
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

test('WF-3 关闭重开画布保持已保存节点与属性', async () => {
  const studio = workspace.locator('[data-testid="workflow-studio"]')
  await studio.locator('button[aria-label="关闭工作流画布"]').click()
  await expect(studio).toBeHidden({ timeout: 10_000 })
  await openStudio(workspace)
  await expect(studio.locator('.wf-node')).toHaveCount(4, { timeout: 20_000 })
  await expect(studio.locator('.wf-node[data-node-kind="prompt"]').first().locator('.wf-node-title')).toHaveText('写验收章节')
})
