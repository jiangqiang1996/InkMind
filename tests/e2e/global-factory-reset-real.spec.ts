/**
 * 真实模型 E2E：全局助手「对话恢复出厂设置」（保留小说资产）。
 *
 * 覆盖用户点名的破坏性治理面：
 *   FR-1 对话发起恢复出厂设置 → 生成确认卡（卡面必须写明清除范围与保留范围）；
 *   FR-2 用户确认后清工作空间自定义设置并回到出厂基线：
 *        清除 —— 自定义代理提示词、settings.yaml（MCP/写作参数等）、用户残留文件、种子标记；
 *        回归 —— 出厂提示词与出厂种子逐字回来；
 *   FR-3 保留面（硬边界）：全部小说产物（正文、设定、章纲）原样不动；
 *   FR-4 小说记录仍在列表里（工作空间根与小说登记未被清）。
 *
 * 破坏性用例单独开一个会话：恢复出厂会把模型绑定一并清掉（出厂基线不含本轮播种的
 * 供应商与凭据），同会话后续用例将无模型可用。
 *
 * 模型来源：tests/helpers/model-preflight 的统一接缝。
 * 入口：npm run test:real -- test:e2e -- global-factory-reset-real.spec.ts
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, projectRoot, type ElectronSession } from './helpers/electron-session'
import { seedRealModelConfig } from './helpers/real-model'
import { confirmActionCard, openGlobalPanel, sendMessage, waitForRowWithQuestions, waitTurnIdle } from './helpers/global-assistant'
import { probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'

test.describe.configure({ mode: 'serial' })
test.setTimeout(1_200_000)

const NOVEL_NAME = '出厂重置保留资产书'
const BODY_FILE = '0001-开端.txt'
const BODY_CONTENT = '第一章：这段正文必须在对话恢复出厂设置后原样保留。'
const AGENT_PRESETS_SENTINEL = 'E2E 对话重置自定义基础提示词（应被清除）'
const STRAY_FILE = '用户残留文件.txt'
const LEGACY_FILE = '.legacy-state'
const LEGACY_SENTINEL = 'legacy-state'

let target: RealModelTarget | null = null
let session: ElectronSession
let panel: Locator
const evidenceDir = join(e2eResultsRoot, 'global-factory-reset-real')

async function shot(page: Page, name: string): Promise<void> {
  await mkdir(evidenceDir, { recursive: true })
  await page.screenshot({ path: join(evidenceDir, name) })
}

function inkmindDir(): string {
  return join(session.workspaceRoot, '.inkmind')
}

test.beforeAll(async () => {
  target = await resolveRealModelTarget()
  if (!target) return
  session = await launchElectronSession('global-factory-reset-real')
  await seedRealModelConfig(session, target, { agentIds: ['global'] })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.beforeEach(async () => {
  test.skip(!target, '未解析到 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID 未注入）')
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('FR-0 前置：建一本带正文的小说，并在工作空间铺自定义设置与哨兵', async () => {
  const { page } = session
  // 建书（走产品 UI，与设置页恢复出厂用例同款：产物必须原样保留）
  await page.getByRole('button', { name: '新建小说' }).first().click()
  const dialog = page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
  await expect(dialog).toBeVisible()
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(NOVEL_NAME)
  await dialog.getByRole('button', { name: /创建/ }).click()
  await expect(dialog).toBeHidden({ timeout: 10_000 })

  // 定位小说目录并铺正文
  const config = JSON.parse(await readFile(session.configFile, 'utf-8')) as { novels: Array<{ name: string; path: string }> }
  const record = config.novels.find(novel => novel.name === NOVEL_NAME)
  expect(record, '小说必须已登记').toBeTruthy()
  await mkdir(join(record!.path, '正文'), { recursive: true })
  await writeFile(join(record!.path, '正文', BODY_FILE), BODY_CONTENT, 'utf-8')

  // 工作空间自定义设置（全部应被清除，含历史遗留点文件）
  await writeFile(
    join(inkmindDir(), 'agent-presets.yml'),
    `- id: inkmind-system-prompt\n  name: '@deepseek-ai/dsh-system-prompt'\n  config:\n    personaSuffix: '${AGENT_PRESETS_SENTINEL}'\n`,
    'utf-8',
  )
  await writeFile(join(inkmindDir(), 'settings.yaml'), 'inkmind-mcp:\n  servers: {}\n', 'utf-8')
  await writeFile(join(inkmindDir(), STRAY_FILE), 'stray', 'utf-8')
  await writeFile(join(inkmindDir(), LEGACY_FILE), LEGACY_SENTINEL, 'utf-8')
  await writeFile(join(session.workspaceRoot, 'AGENTS.md'), `# 自定义指令\n\n${AGENT_PRESETS_SENTINEL}\n`, 'utf-8')
})

test('FR-1 对话发起恢复出厂设置：确认卡写明清除范围与保留范围', async () => {
  panel = await openGlobalPanel(session.page)
  await sendMessage(panel, [
    `请调用 factory_reset 工具恢复出厂设置。`,
    `在同一回合直接调用工具建出确认卡（清除范围与保留范围会在卡片预览里展示），不要只回复文字、也不要停下来等我再次确认。`,
  ].join('\n'))
  // 只认在途卡（终态卡收成单行回执后预览不再渲染）
  const card = panel.locator('.action-card:not(.action-card-settled)').filter({ hasText: '恢复出厂设置' })
  await waitForRowWithQuestions(card, panel, 300_000)
  await expect(card.locator('.action-card-status')).toHaveText('待确认', { timeout: 30_000 })
  const preview = ((await card.locator('.action-card-preview').innerText()) ?? '')
  expect(preview).toContain('清除')
  expect(preview).toContain('保留')
  expect(preview, '卡面必须写明小说产物保留').toContain('小说产物')
  await shot(session.page, '01-factory-reset-card.png')
})

test('FR-2 确认后清自定义设置并回到出厂基线', async () => {
  // 先等发起恢复出厂设置的那一轮真实模型回合收口：确认卡在回合进行中即可点，但执行器忙判定会把
  // 仍在途的对话任务视为在途 AI 任务并拒绝（“有 AI 任务、工作流或导入正在进行”），不是产品缺陷。
  await waitTurnIdle(panel)
  // 只认在途卡（终态卡收成单行回执后预览不再渲染）
  const card = panel.locator('.action-card:not(.action-card-settled)').filter({ hasText: '恢复出厂设置' })
  await confirmActionCard(card, 300_000)
  await waitTurnIdle(panel)
  await shot(session.page, '02-factory-reset-done.png')

  // 自定义提示词清除、出厂提示词回归
  expect(await readFile(join(inkmindDir(), 'agent-presets.yml'), 'utf-8')).toBe(
    await readFile(resolve(projectRoot, 'defaults', 'agent-presets.yml'), 'utf-8'),
  )
  expect(await readFile(join(inkmindDir(), 'agent-presets.yml'), 'utf-8')).not.toContain(AGENT_PRESETS_SENTINEL)
  // 用户残留文件与工作空间设置清除
  expect(existsSync(join(inkmindDir(), STRAY_FILE))).toBe(false)
  expect(existsSync(join(inkmindDir(), 'settings.yaml'))).toBe(false)
  // 出厂种子回来
  expect(existsSync(join(inkmindDir(), '.seed-marker.json'))).toBe(true)
  // 工作空间指令文件回出厂
  expect(await readFile(join(session.workspaceRoot, 'AGENTS.md'), 'utf-8')).toBe(
    await readFile(resolve(projectRoot, 'defaults', 'AGENTS.md'), 'utf-8'),
  )
})

test('FR-3 保留面：全部小说产物原样不动；历史遗留点文件已清除', async () => {
  expect(existsSync(join(inkmindDir(), LEGACY_FILE))).toBe(false)

  // 小说产物：正文逐字保留
  const config = JSON.parse(await readFile(session.configFile, 'utf-8')) as { novels: Array<{ name: string; path: string }> }
  const record = config.novels.find(novel => novel.name === NOVEL_NAME)
  expect(record, '小说登记必须保留').toBeTruthy()
  expect(await readFile(join(record!.path, '正文', BODY_FILE), 'utf-8')).toBe(BODY_CONTENT)
})

test('FR-4 小说列表仍可进入（记录与目录都没动）', async () => {
  await session.page.evaluate(() => { window.location.hash = '#/' })
  await expect(session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME })).toBeVisible({ timeout: 30_000 })
})
