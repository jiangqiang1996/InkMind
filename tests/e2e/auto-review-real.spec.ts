/**
 * `auto`（自动审查，实验档）E2E（真实模型车道）：界面切档 → 真实模型审查 → 工具真的执行。
 *
 * 覆盖本会话修复的审查链缺口：
 *  - 审查请求必须是官方消息形状（content blocks）——裸字符串会让 pi-ai 适配器抛错、
 *    再被 fail-closed 吞掉，表现是「自动审查永远转人工」；
 *  - 审查预算必须容纳推理型模型的思考段（32 token 下正文为空 → 恒转人工）；
 *  - 审查放行后工具按 `auto` 的沙箱轴（无沙箱）真实落盘，且不产生审批卡。
 *
 * 真实模型不可服务时整组 skip（与其它 real-model 套件同口径）。
 */
import { test, expect, type Page } from '@playwright/test'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir } from './helpers/workspace'
import { probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig } from './helpers/real-model'

test.describe.configure({ mode: 'serial' })
test.setTimeout(1_500_000)

const NOVEL = '自动审查真实模型验收'
const TARGET = '资料库/参考资料/题材.md'
const ORIGINAL = '原始素材：雨夜的码头。'
const UPDATED = '修订素材：雨夜的码头与旧仓库。'
const AUTO = '自动审查'
const WORKSPACE_WRITE = '工作区内修改'

let session: ElectronSession
let workspace: Page
let realModel: RealModelTarget | null = null

function composer(scope: Page): ReturnType<Page['locator']> {
  return scope.locator('.workspace-panel.open .chat-textarea textarea')
}

function targetPath(): string {
  return join(novelDir(session, NOVEL), TARGET)
}

/** 打开右栏面板并等权限控件就绪 */
async function openChatPanel(scope: Page): Promise<void> {
  if (await scope.locator('.workspace-panel.open').count() === 0) await scope.getByTestId('ai-assistant-btn').click()
  await expect(scope.locator('.workspace-panel.open')).toHaveCount(1, { timeout: 20_000 })
  await expect(scope.getByTestId('approval-mode-toggle')).toBeVisible({ timeout: 20_000 })
}

/** 切到需要风险确认的档位：菜单选择 → 勾选「我已了解风险」→ 确认 */
async function selectRiskyMode(scope: Page, label: string): Promise<void> {
  await scope.getByTestId('approval-mode-toggle').click()
  const menu = scope.locator('.n-dropdown-menu')
  await expect(menu).toBeVisible()
  await menu.getByText(label, { exact: true }).first().click()
  const dialog = scope.getByTestId('approval-risk-dialog')
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  const confirm = dialog.getByTestId('approval-risk-confirm')
  await expect(confirm).toBeDisabled()
  await dialog.getByTestId('approval-risk-ack').click()
  await expect(confirm).toBeEnabled()
  await confirm.click()
  await expect(dialog).toBeHidden({ timeout: 15_000 })
}

/** 切回不需要风险确认的档位（收尾复位） */
async function selectMode(scope: Page, label: string): Promise<void> {
  await scope.getByTestId('approval-mode-toggle').click()
  const menu = scope.locator('.n-dropdown-menu')
  await expect(menu).toBeVisible()
  await menu.getByText(label, { exact: true }).first().click()
  await expect(scope.locator('.n-dropdown-menu')).toBeHidden({ timeout: 15_000 })
}

/** 发一句话并等一轮收尾（真实模型可能多轮工具循环） */
async function runPrompt(scope: Page, text: string): Promise<void> {
  const input = composer(scope)
  const panel = scope.locator('.workspace-panel.open')
  await expect(input).toBeEnabled({ timeout: 60_000 })
  const before = await panel.locator('.message-item .ai-bubble').count()
  await input.fill(text)
  await input.press('Enter')
  await expect.poll(() => panel.locator('.message-item .ai-bubble').count(), { timeout: 300_000, intervals: [1_000] }).toBeGreaterThan(before)
  // 推理模型单轮可思考数分钟：等回合自然收口，不再 120s 提前中止（断言语义不变）
  const settled = await panel.locator('.abort-btn').waitFor({ state: 'detached', timeout: 360_000 }).then(() => true).catch(() => false)
  if (!settled) {
    await panel.locator('.abort-btn').click({ timeout: 10_000 }).catch(() => undefined)
    await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 60_000 })
  }
}

test.beforeAll(async () => {
  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')

  session = await launchElectronSession('auto-review-real')
  await createNovelViaUI(session.page, NOVEL)
  await seedRealModelConfig(session, realModel!, { agentIds: ['novel-general', 'novel-writer'] })

  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  await workspace.bringToFront()
  await mkdir(join(novelDir(session, NOVEL), '资料库', '参考资料'), { recursive: true })
  await writeFile(targetPath(), ORIGINAL, 'utf-8')
  await openChatPanel(workspace)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('A1 自动审查档：真实模型审查放行后，工具按无沙箱档位真实落盘且不推审批卡', async () => {
  await selectRiskyMode(workspace, AUTO)
  await expect(workspace.getByTestId('approval-mode-toggle')).toContainText(AUTO)

  // 观察台账要求先读后写：提示词显式给出工具名、参数形态与禁止纯文本回答
  const prompt = `这是工具调用任务，禁止只回复文字说明。请立即依次调用两个工具：1) read，参数 {"file_path":"${TARGET}"}；2) write，参数 {"file_path":"${TARGET}","content":"${UPDATED}"}。不要询问，不要调用其它工具。`
  const changed = async (): Promise<boolean> => (await readFile(targetPath(), 'utf-8')) !== ORIGINAL
  await runPrompt(workspace, prompt)
  // 真实模型偶发只回文本不调工具：逐轮追问（最多三轮），断言的是审查放行后写入真的发生
  for (let round = 0; round < 3 && !await changed(); round += 1) {
    await runPrompt(workspace, `上一轮没有写入文件。这是工具调用任务，禁止纯文本回答：立即调用 read 读取 ${TARGET}，随后立即调用 write 把 content 写成「${UPDATED}」（file_path 为 ${TARGET}）。`)
  }
  await expect.poll(changed, { timeout: 120_000, intervals: [1_000] }).toBe(true)
  expect(await readFile(targetPath(), 'utf-8')).toContain('旧仓库')

  // 审查放行的调用不应产生审批卡（审批面只在审查拒绝时才介入）
  const card = workspace.locator('.chat-action-dock [data-testid="approval-card"]')
  await expect(card).toHaveCount(0)
  const transcript = (await workspace.locator('.workspace-panel.open').allInnerTexts()).join('\n')
  expect(transcript).not.toContain('自动审查未放行')

  // 收尾：切回出厂缺省，避免影响同机后续手工使用
  await selectMode(workspace, WORKSPACE_WRITE)
  await expect(workspace.getByTestId('approval-mode-toggle')).toContainText(WORKSPACE_WRITE)
})
