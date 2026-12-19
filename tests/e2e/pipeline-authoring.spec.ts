/**
 * 专项 E2E：编排视图的区块树自动落盘不得把「合法的编辑中间态」发出去被主进程拒绝。
 *
 * 钉的用户报出的缺陷（`Error invoking remote method 'pipeline:update': Error: 任务目标无效`）：
 * 编排视图没有「保存」钮，区块树每次改动直接落盘，而宿主对「任务目标非空」是权威闸门。
 * 于是「刚点添加任务」（目标还空着）这个合法中间态被发出去即被拒，作者看到的是调 IPC 的
 * 英文报错栈而非可读原因，且失败后 store 不更新、输入框内容会被下一次成功落盘悄悄回退。
 *
 * 四条断言：
 *   1. 空目标的新任务块 → 就地给出「编排尚未落盘」中文原因，**零**原始 IPC 报错 toast；
 *   2. 补齐目标后原因条消失、定义自动落盘（经 pipeline.list 读宿主契约，非面板内部状态）；
 *   3. 作者敲的字不被回退（BlockTreeEditor 是纯受控组件，显示数据源与落盘成败必须解耦）；
 *   4. 切视图往返后内容仍在（落盘成功即交还 store 副本为显示真源）。
 */
import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let session: ElectronSession
let workspace: Page
let novelId = ''
let seededId = ''

/** 一个已合规的任务块（编排视图的起始状态必须可落盘，否则断言的是另一条路径）。
 *  形状对齐 shared/types/pipeline 的 PipelineTaskBlock；e2e 不在 tsconfig 检查面内，
 *  按 tests/e2e/pipeline.spec.ts 的既有写法就地声明，不从 @shared 引入类型 */
const SEEDED_TASK = {
  kind: 'task',
  id: 'seed-task',
  agentId: 'writer',
  goal: '写第一章',
  writes: ['正文说明/seed.md'],
}

interface PipelineListRow { id: string, blocks: Array<{ goal?: string }> }

const pipe = {
  create: (name: string) =>
    workspace.evaluate(async (payload) => window.inkmind.pipeline.create(payload as Parameters<typeof window.inkmind.pipeline.create>[0]), { novelId, name, blocks: [SEEDED_TASK] }),
  list: () => workspace.evaluate(async (payload) => window.inkmind.pipeline.list(payload), { novelId }),
}

/** 宿主契约读回：种子的目标清单（debounce 落盘是异步的，用轮询等它收敛） */
async function seededGoals(): Promise<string[]> {
  const rows = (await pipe.list()).pipelines as PipelineListRow[]
  return rows.find(row => row.id === seededId)?.blocks.map(block => block.goal ?? '') ?? []
}

test.beforeAll(async () => {
  session = await launchElectronSession('pipeline-authoring')
  const novelName = `编排自动落盘-${Date.now()}`
  await createNovelViaUI(session.page, novelName)
  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  workspace = await opening
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  novelId = await workspace.evaluate(() => {
    const matched = location.hash.match(/\/novel\/(.+)/)
    return matched ? decodeURIComponent(matched[1]) : ''
  })
  expect(novelId).not.toBe('')
  seededId = (await pipe.create('编排落盘验证')).pipeline.id
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('编排视图：空目标中间态给中文原因且不调 IPC，补齐后自动落盘且输入不回退', async () => {
  const panel = workspace.locator('section[aria-label="流水线工坊"]')
  if (!(await panel.isVisible().catch(() => false))) {
    await workspace.locator('.topbar-btn[title="流水线"]').click()
  }
  await expect(panel).toBeVisible()
  await panel.getByRole('tab', { name: '编排' }).click()

  const entry = panel.locator('.pipeline-authoring-entry').first()
  await expect(entry).toBeVisible()
  const editor = entry.locator('.block-tree')
  const violation = entry.locator('.pipeline-authoring-violation')
  /** 回归症状定位：调 IPC 的原始报错栈（英文）与宿主中文拒绝文案都不得出现在 toast 里 */
  const rawErrorToast = workspace.locator('.n-message').filter({ hasText: 'Error invoking remote method' })

  // ① 点「添加任务」＝合法的编辑中间态（目标还空着）
  await editor.getByRole('button', { name: '添加任务' }).click()
  const newCard = editor.locator('.block-card[data-block-kind="task"]').last()
  await expect(newCard).toBeVisible()
  await expect(violation).toBeVisible()
  await expect(violation).toContainText('编排尚未落盘')
  await expect(violation).toContainText('目标不能为空')
  await expect(rawErrorToast).toHaveCount(0)
  // 宿主拒绝文案同样不得冒泡成 toast（原因只走就地原因条这一条通道）
  await expect(workspace.locator('.n-message').filter({ hasText: '任务目标无效' })).toHaveCount(0)

  // ② 补齐目标 → 原因条消失并自动落盘
  const textarea = newCard.locator('.block-field').filter({ hasText: '目标' }).locator('textarea')
  await textarea.fill('把第一章扩写到两千字')
  await expect(violation).toBeHidden()
  await expect.poll(seededGoals, { timeout: 10_000 }).toEqual(['写第一章', '把第一章扩写到两千字'])

  // ③ 输入不被回退：受控组件的显示数据源与落盘成败解耦
  await expect(textarea).toHaveValue('把第一章扩写到两千字')
  await expect(rawErrorToast).toHaveCount(0)

  // ④ 切视图往返一次（落盘成功即交还 store 副本为显示真源），内容仍在
  await panel.getByRole('tab', { name: '运行' }).click()
  await panel.getByRole('tab', { name: '编排' }).click()
  const lastGoal = panel.locator('.block-card[data-block-kind="task"]').last()
    .locator('.block-field').filter({ hasText: '目标' }).locator('textarea')
  await expect(lastGoal).toHaveValue('把第一章扩写到两千字')
  await expect(violation).toBeHidden()

  expect(session.consoleErrors).toEqual([])
})
