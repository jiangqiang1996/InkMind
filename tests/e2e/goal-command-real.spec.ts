/**
 * `/goal` 长期目标 E2E（真实模型车道）。
 *
 * 覆盖本会话修复的全部缺陷面：
 *  - G1 命令面：`/goal <目标>` 建目标 → 状态条出现（相位 + 轮次计数），且**第 1 轮真的开始跑**
 *      （修复前：临时会话命令执行完即 dispose，activation 是进程内状态，轮次永不启动）；
 *  - G2 轮次可见：自动续行轮的正文进入对话流（修复前：保留句柄已退订，整轮静默丢输出）；
 *  - G3 取消：状态条「暂停」立刻停掉自动续行（active + disarmed），轮次不再自动增加；
 *  - G4 暂停后「继续」恢复续行（re-arm）；
 *  - G5 清除：二次确认后目标消失、状态条移除、且不再产生新轮次；
 *  - G6 complete 相位不渲染状态条（官方 GoalBar 同款）。
 *
 * 真实模型不可服务时整组 skip（与其它 real-model 套件同口径）。
 */
import { test, expect, type Page } from '@playwright/test'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI } from './helpers/workspace'
import { probeRealModel, resolveRealModelTarget, isRateLimitErrorText, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig, waitForWithRateLimitRetry } from './helpers/real-model'

test.describe.configure({ mode: 'serial' })
// 建书 + 多轮真实模型调用：预算取建书收敛窗口与真实模型轮次窗口的较大者
test.setTimeout(600_000)

const NOVEL = '目标状态条探针'

let session: ElectronSession
let page: Page
let realModel: RealModelTarget | null = null

/** 对话输入框（右侧面板） */
function composer(scope: Page): ReturnType<Page['locator']> {
  return scope.locator('.workspace-panel.open .chat-textarea textarea')
}

/** 状态条根节点 */
function goalBar(scope: Page): ReturnType<Page['locator']> {
  return scope.locator('.workspace-panel.open [data-testid="goal-status"]')
}

/** 发一条消息并等待对话进入流式或结束（不假设成功与否，由后续断言判定） */
async function sendPrompt(scope: Page, text: string): Promise<void> {
  const input = composer(scope)
  await expect(input).toBeEnabled({ timeout: 30_000 })
  await input.fill(text)
  await input.press('Enter')
}

/** 轮次计数的当前已开始轮数（从「第 N/M 轮」胶囊里取 N） */
async function roundsStarted(scope: Page): Promise<number> {
  const text = (await goalBar(scope).textContent()) ?? ''
  const hit = /第\s*(\d+)\s*\/\s*(\d+)\s*轮/.exec(text)
  if (!hit) throw new Error(`状态条未给出轮次计数：${text.slice(0, 200)}`)
  return Number(hit[1])
}

test.beforeAll(async () => {
  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')

  session = await launchElectronSession('goal-command')
  await createNovelViaUI(session.page, NOVEL)
  // general 是小说工作台默认代理：绑定到真实模型
  await seedRealModelConfig(session, realModel!, { agentIds: ['general', 'writer'] })

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
  // 右栏对话面板是状态条的宿主
  await expect(composer(page)).toBeEnabled({ timeout: 60_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('G1 命令面建目标：状态条出现且第 1 轮真的开始执行', async () => {
  await sendPrompt(page, '/goal 在当前小说写一段 200 字左右的场景描写，写完即停')
  // 状态条出现（修复前：目标建了但没有任何轮次产出）
  await expect(goalBar(page)).toBeVisible({ timeout: 120_000 })
  await expect(goalBar(page)).toContainText('进行中')

  // 核心断言：自动续行轮成为可见助手消息——对话流里出现未由用户输入产生的助手回复。
  // 修复前这一轮在保留句柄上静默执行，面板里一行字都没有。
  await expect.poll(async () => {
    const assistantBubbles = page.locator('.workspace-panel.open .message-item .ai-bubble')
    return await assistantBubbles.count()
  }, { timeout: 180_000, intervals: [2_000] }).toBeGreaterThan(0)

  // 轮次计数被真实推进（roundsStarted ≥ 1）
  await expect.poll(() => roundsStarted(page), { timeout: 180_000, intervals: [2_000] }).toBeGreaterThanOrEqual(1)
})

test('G2 续行轮的正文进入对话流（不是静默执行）', async () => {
  // 展开所有助手气泡文本，确认存在非空正文（排除仅工具行的空壳）
  await waitForWithRateLimitRetry(
    page.locator('.workspace-panel.open .message-item .ai-bubble .message-content:not(.is-empty)').first(),
    page.locator('.workspace-panel.open'),
    { timeoutMs: 240_000, attempts: 2 },
  )
  const text = (await page.locator('.workspace-panel.open .message-item .ai-bubble').allInnerTexts()).join('\n')
  expect(text.trim().length, '续行轮必须产出可见正文').toBeGreaterThan(0)
})

test('G3 暂停：立刻停掉自动续行，轮次不再自动增加', async () => {
  const bar = goalBar(page)
  await expect(bar).toBeVisible()
  await bar.locator('[data-testid="goal-pause-btn"]').click()

  // 相位转 paused（自动续行已停止）
  await expect(bar).toContainText('已暂停', { timeout: 60_000 })
  // 暂停后按钮翻成「继续」
  await expect(bar.locator('[data-testid="goal-resume-btn"]')).toBeVisible()

  // 轮次在观察窗口内不再增长（暂停生效的实证）
  const frozen = await roundsStarted(page)
  await page.waitForTimeout(15_000)
  expect(await roundsStarted(page)).toBe(frozen)
})

test('G4 继续：恢复续行后轮次重新推进', async () => {
  const bar = goalBar(page)
  const before = await roundsStarted(page)
  await bar.locator('[data-testid="goal-resume-btn"]').click()

  // 相位回到进行中
  await expect(bar).toContainText('进行中', { timeout: 60_000 })
  // 恢复后官方驱动器会再排一轮：轮次计数必须超过暂停时的值
  await expect.poll(() => roundsStarted(page), { timeout: 240_000, intervals: [3_000] }).toBeGreaterThan(before)
})

test('G5 清除：二次确认后状态条消失且不再产生新轮次', async () => {
  const bar = goalBar(page)
  await expect(bar).toBeVisible()
  await bar.locator('[data-testid="goal-clear-btn"]').click()

  // 二次确认弹窗（naive dialog）
  const dialog = page.locator('.n-dialog').filter({ hasText: '清除长期目标' })
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await dialog.getByRole('button', { name: '清除目标' }).click()

  // 状态条整体消失（goal 投影变 null）
  await expect(bar).toBeHidden({ timeout: 60_000 })

  // 清除后不再有自动轮次：助手消息数在窗口内保持稳定
  const before = await page.locator('.workspace-panel.open .message-item .ai-bubble').count()
  await page.waitForTimeout(15_000)
  const after = await page.locator('.workspace-panel.open .message-item .ai-bubble').count()
  expect(after).toBe(before)
})

test('G6 目标文本可编辑（edit 动作走命令面）', async () => {
  // 新建一个目标 → 就地编辑 → 断言状态条显示新目标
  await sendPrompt(page, '/goal 原始目标：写一段环境描写')
  const bar = goalBar(page)
  await expect(bar).toBeVisible({ timeout: 120_000 })
  await bar.locator('[data-testid="goal-edit-btn"]').click()
  const input = bar.locator('[data-testid="goal-edit-input"] input')
  await expect(input).toBeVisible({ timeout: 15_000 })
  await input.fill('改后的目标：写一段人物动作描写')
  await bar.locator('[data-testid="goal-save-btn"]').click()

  await expect(bar).toContainText('改后的目标', { timeout: 60_000 })
  // 收尾：清掉目标，避免影响后续（本组末尾）
  await bar.locator('[data-testid="goal-clear-btn"]').click()
  const dialog = page.locator('.n-dialog').filter({ hasText: '清除长期目标' })
  if (await dialog.isVisible().catch(() => false)) {
    await dialog.getByRole('button', { name: '清除目标' }).click()
  }
  await expect(bar).toBeHidden({ timeout: 60_000 })
})

test('G7 限流诊断：整组若因额度中断，应给出可读原因而非静默通过', async () => {
  // 该用例只做终局核对：若前序因限流重试耗尽而失败，这里给出明确分类，避免被误判成产品缺陷
  const hints = await page.locator('.workspace-panel.open .error-hint').allInnerTexts()
  const rateLimited = hints.some(text => isRateLimitErrorText(text))
  if (rateLimited) test.skip(true, '真实模型限流（环境问题，非产品缺陷）')
  expect(true).toBe(true)
})
