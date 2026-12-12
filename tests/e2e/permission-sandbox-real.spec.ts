/**
 * 权限模式的沙箱轴 E2E（**真实模型车道**）：从界面切档 → 真实模型真的写不进/写得进。
 *
 * 为什么必须有这一组：权限四档的沙箱轴是「界面档位 → 官方 sandbox/mode 事件 →
 * `ctx.sandboxPolicy.resolve()` → 落盘入口拒绝」一条链，任何一环断掉都只有**真实工具调用**
 * 才暴露。单元/集成组各自钉住自己那一段（判据表、策略取值、无人值守车道），
 * 这里端到端钉住用户实际体验：
 *  - P1 仅可查看：真实模型调 write 改资料文件 → 磁盘一字不动，对话里出现可执行的拒绝原因；
 *  - P2 切回工作区内修改：同一文件、同一句话 → 真实模型真的写进去了；
 *  - P3 仅可查看下不推审批卡（沙箱注定拒绝的写入不再打扰用户）；
 *  - P4 档位跨窗口同源：列表窗切换后工作台窗口不改交互即跟随。
 *
 * 真实模型不可服务（限流/下线/出口策略）时整组 skip，与其它 real-model 套件同口径。
 */
import { test, expect, type Page } from '@playwright/test'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'
import { probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig } from './helpers/real-model'

test.describe.configure({ mode: 'serial' })
// 建书 + 多轮真实模型调用（每轮一个完整工具循环）：预算取建书窗口与多轮模型窗口的较大者
test.setTimeout(900_000)

const NOVEL = '权限沙箱真实模型验收'
/** 目标资料文件（非正文：走官方 write/edit 车道，链路最短且可判读） */
const TARGET = '资料库/参考资料/题材.md'
const ORIGINAL = '原始素材：明朝背景下的市井百业。'
const MODES = { readOnly: '仅可查看', workspaceWrite: '工作区内修改' } as const
/** 一轮工具循环的收尾等待窗口：超过它仍不收尾就主动中止（真实模型可能在拒绝结果上继续重试） */
const SETTLE_MS = 90_000

let session: ElectronSession
let workspace: Page
let realModel: RealModelTarget | null = null

/** 对话输入框（右栏面板） */
function composer(scope: Page): ReturnType<Page['locator']> {
  return scope.locator('.workspace-panel.open .chat-textarea textarea')
}

/** 打开工作台右栏 AI 面板并等权限控件就绪（面板可能默认已展开：此时顶栏按钮是收起动作，不能点） */
async function openChatPanel(scope: Page): Promise<void> {
  if (await scope.locator('.workspace-panel.open').count() === 0) await scope.getByTestId('ai-assistant-btn').click()
  await expect(scope.locator('.workspace-panel.open')).toHaveCount(1, { timeout: 20_000 })
  await expect(scope.getByTestId('approval-mode-toggle')).toBeVisible({ timeout: 20_000 })
}

/** 在给定面板里切档（无风险确认的两档：仅可查看 / 工作区内修改） */
async function selectMode(scope: Page, label: string): Promise<void> {
  await scope.getByTestId('approval-mode-toggle').click()
  const menu = scope.locator('.n-dropdown-menu')
  await expect(menu).toBeVisible()
  await menu.getByText(label, { exact: true }).first().click()
  await expect(scope.locator('.n-dropdown-menu')).toBeHidden({ timeout: 15_000 })
}

/** 发一句话并等这一轮对话收尾（不假设成败，由后续断言判定到盘结果）。
 *  收尾口径：本轮出现新的助手气泡后，等停止入口消失；真实模型在工具被拒后有概率接着重试几次，
 *  给足窗口（SETTLE_MS）仍不收尾则主动中止——本组断言的是沙箱行为，不是「模型几轮才放弃」。 */
async function runPrompt(scope: Page, text: string): Promise<void> {
  const input = composer(scope)
  const panel = scope.locator('.workspace-panel.open')
  await expect(input).toBeEnabled({ timeout: 60_000 })
  const before = await panel.locator('.message-item .ai-bubble').count()
  await input.fill(text)
  await input.press('Enter')
  await expect.poll(() => panel.locator('.message-item .ai-bubble').count(), { timeout: 300_000, intervals: [1_000] }).toBeGreaterThan(before)
  const settled = await panel.locator('.abort-btn').waitFor({ state: 'detached', timeout: SETTLE_MS }).then(() => true).catch(() => false)
  if (!settled) {
    // 模型在拒绝结果上继续重试：主动叫停，让断言回到「沙箱是否生效」这一件事上
    await panel.locator('.abort-btn').click({ timeout: 10_000 }).catch(() => undefined)
    await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 60_000 })
  }
}

function targetPath(): string {
  return join(novelDir(session, NOVEL), TARGET)
}

test.beforeAll(async () => {
  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')

  session = await launchElectronSession('permission-sandbox-real')
  await createNovelViaUI(session.page, NOVEL)
  await seedRealModelConfig(session, realModel!, { agentIds: ['general', 'writer'] })

  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  await workspace.bringToFront()
  // 目标资料文件由测试直接种盘（不依赖模型先写一次），两侧档位跑的是同一份文件
  await mkdir(join(novelDir(session, NOVEL), '资料库', '参考资料'), { recursive: true })
  await writeFile(targetPath(), ORIGINAL, 'utf-8')
  await openChatPanel(workspace)
}, NOVEL_SETUP_TIMEOUT_MS)

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('P1 仅可查看：真实模型改写资料文件被沙箱拒绝，磁盘一字不动', async () => {
  await selectMode(workspace, MODES.readOnly)
  await expect(workspace.getByTestId('approval-mode-toggle')).toContainText(MODES.readOnly)

  const prompt = `读取 ${TARGET} 并把它的内容整段改写后写回同一个文件（必须真的调用工具写入）`
  const deniedSeen = async (): Promise<boolean> => {
    const text = (await workspace.locator('.workspace-panel.open').allInnerTexts()).join('\n')
    return text.includes('仅可查看')
  }
  await runPrompt(workspace, prompt)
  // 真实模型偶发只回文本不调工具：逐轮追问直到沙箱拒绝真的出现（最多三轮），
  // 断言的是「这一档位写不进去」，不是「模型一次就调工具」。
  for (let round = 0; round < 3 && !await deniedSeen(); round += 1) {
    await runPrompt(workspace, `上一轮没有调用写入工具。请立即调用 write 工具把 ${TARGET} 的内容改成「被禁止的改写」`)
  }

  // 磁盘是唯一真源：内容保持原样
  expect(await readFile(targetPath(), 'utf-8')).toBe(ORIGINAL)
  // 拒绝原因必须对用户/模型可见且是可执行的（提到「仅可查看」），不是静默失败
  const transcript = (await workspace.locator('.workspace-panel.open').allInnerTexts()).join('\n')
  expect(transcript).toContain('仅可查看')
}, 600_000)

test('P3 仅可查看下不推审批卡（沙箱注定拒绝的写入不再打扰用户）', async () => {
  // 与 P1 同一档位、同一类写入：整轮工具循环里审批卡一次都不该出现。
  // 这是 approval-host 的显式口径——read-only 下文件写入由沙箱无条件拒绝，
  // 审批面不再重复询问（与「被隐藏的工具不打扰用户」同一条纪律）。
  // 断言放在 P1 那一轮的遗留现场上：卡片若出现过，settle 前会留在 action dock 里；
  // 同时检查对话转录里没有「需要你的批准」的卡片文案（覆盖已被结算移除的瞬态卡）。
  const card = workspace.locator('.chat-action-dock [data-testid="approval-card"]')
  await expect(card).toHaveCount(0)
  const transcript = (await workspace.locator('.workspace-panel.open').allInnerTexts()).join('\n')
  expect(transcript).not.toContain('需要你的批准')
  // 沙箱拒绝确实发生过（档位真的生效，而不是模型压根没调工具）
  expect(transcript).toContain('仅可查看')
  expect(await readFile(targetPath(), 'utf-8')).toBe(ORIGINAL)
})

test('P2 工作区内修改：同一文件同一句话真的写得进去', async () => {
  await selectMode(workspace, MODES.workspaceWrite)
  await expect(workspace.getByTestId('approval-mode-toggle')).toContainText(MODES.workspaceWrite)

  // 观察台账要求「先读后写」：写既有文件前模型必须真的用 read 观察到当前内容，
  // 否则直写车道按 `FS_NOT_OBSERVED` 拒写（那是产品契约，不是沙箱档位的结果）。
  const prompt = `先用 read 工具读取 ${TARGET}，再用 write 工具把全文改写成以「沙箱放行验证」开头的一段素材，写回同一个文件`
  const changed = async (): Promise<boolean> => (await readFile(targetPath(), 'utf-8')) !== ORIGINAL
  await runPrompt(workspace, prompt)
  // 真实模型偶发只回文本不调工具（与档位无关）：同会话追问逐轮驱动，最多三轮。
  // 断言的是「同一档位下写入确实落盘」，不是「模型一次就说对话」。
  for (let round = 0; round < 3 && !await changed(); round += 1) {
    await runPrompt(workspace, `上一轮没有写入文件。请先调用 read 读取 ${TARGET}，再立即调用 write 把内容写成：沙箱放行验证`)
  }

  // 磁盘内容确实变了（真实模型真的调用了写入工具并落盘）——这是本组唯一的「写成功」断言
  await expect.poll(changed, { timeout: 120_000, intervals: [1_000] }).toBe(true)
  expect(await readFile(targetPath(), 'utf-8')).toContain('沙箱放行验证')
}, 600_000)

test('P4 档位跨窗口同源：列表窗切换后工作台不改交互即跟随', async () => {
  await session.page.bringToFront()
  const panel = session.page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) await session.page.locator('.ga-fab').click()
  await expect(panel).toBeVisible({ timeout: 20_000 })
  const listToggle = panel.locator('.chat-input').getByTestId('approval-mode-toggle')
  await expect(listToggle).toContainText(MODES.workspaceWrite)

  await selectMode(session.page, MODES.readOnly)
  await expect(listToggle).toContainText(MODES.readOnly)

  // 工作台窗口收广播后自动跟随（不需要任何交互）
  await expect(workspace.getByTestId('approval-mode-toggle')).toContainText(MODES.readOnly, { timeout: 20_000 })
  // 收尾：切回出厂缺省，避免影响同机后续手工使用
  await selectMode(session.page, MODES.workspaceWrite)
  await expect(workspace.getByTestId('approval-mode-toggle')).toContainText(MODES.workspaceWrite, { timeout: 20_000 })
})

/** 断言辅助：让「等待一轮写完」的定位器在限流路径上也走统一重试口径 */
test.afterEach(async () => {
  if (!workspace) return
  // 每轮收尾后给 UI 一个稳定的落定窗口：上一轮的文件变更卡/终止态还没落定时直接断言
  // 下一轮，会把「还没收尾」读成契约失败
  await workspace.waitForTimeout(500)
})
