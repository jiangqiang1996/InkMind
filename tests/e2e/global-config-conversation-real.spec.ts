/**
 * 真实模型 E2E：全局助手「对话驱动全局配置」全族。
 *
 * 覆盖用户点名的对话驱动配置面（每项都是「模型发起 → 确认卡 → 用户确认 → 落盘」，
 * 模型永远无法静默改全局配置）：
 *   CFG-1 技能：对话创建多文件技能（SKILL.md + references/ + scripts/，common 分类全局助手即装即用）；
 *   CFG-2 技能绑定：对话把技能绑给另一个内置代理（manage_skills bind）；
 *   CFG-3 工具权限：对话配置某代理的工具可见清单（update_tool_bindings）——
 *         绑定表是工具能力的唯一真源，未列入者对该代理完全不可见；
 *   CFG-4 MCP：对话写入 MCP 服务器配置（update_mcp_config）并热重载；
 *   CFG-5 建书：对话创建小说（create_novel）—— 小说目录与列表卡片都要出现；
 *
 * 模型来源：tests/helpers/model-preflight 的统一 provider 接缝（INKMIND_TEST_LLM_*）。
 * 入口：npm run test:real -- test:e2e -- global-config-conversation-real.spec.ts
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { seedRealModelConfig } from './helpers/real-model'
import {
  confirmActionCard,
  openGlobalPanel,
  sendMessage,
  waitForRowWithQuestions,
  waitTurnIdle,
} from './helpers/global-assistant'
import { probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { readFactoryJson } from './fixtures/factory-json'
import { expandChatProcess } from './helpers/chat-process'

test.describe.configure({ mode: 'serial', retries: 1 })
test.setTimeout(1_800_000)

const SKILL_ID = 'global-config-real-e2e'
const SKILL_NAME = '对话配置验收技能'
const TOKEN = 'INKMIND-CONFIG-E2E-TOKEN'
const CHECKLIST_LINE = '对话配置验收用的清单条目'
const NOVEL_NAME = '对话配置验收书'
const MCP_SERVER_NAME = 'e2e-demo-server'

let target: RealModelTarget | null = null
let session: ElectronSession
let panel: Locator
/** 工具中文标签（出厂常量真源：断言工具轨迹按标签定位，不手抄文案） */
let toolLabels: Record<string, string>
const evidenceDir = join(e2eResultsRoot, 'global-config-conversation-real')

/** 截图取证（每个交互节点一张） */
async function shot(page: Page, name: string): Promise<void> {
  await mkdir(evidenceDir, { recursive: true })
  await page.screenshot({ path: join(evidenceDir, name) })
}

/** 工作空间 .inkmind 目录 */
function inkmindDir(): string {
  return join(session.workspaceRoot, '.inkmind')
}

/** 工具绑定表（工作空间真源） */
async function toolBindings(): Promise<Record<string, string[]>> {
  const raw = await readFile(join(inkmindDir(), 'agents', 'tool-bindings.json'), 'utf-8').catch(() => '{}')
  const parsed = JSON.parse(raw) as { bindings?: Record<string, string[]> }
  return parsed.bindings ?? {}
}

/** 技能绑定表（工作空间真源） */
async function skillBindings(): Promise<Record<string, string[]>> {
  const raw = await readFile(join(inkmindDir(), 'agents', 'skill-bindings.json'), 'utf-8').catch(() => '{}')
  const parsed = JSON.parse(raw) as { bindings?: Record<string, string[]> }
  return parsed.bindings ?? {}
}

test.beforeAll(async () => {
  target = await resolveRealModelTarget()
  if (!target) return
  const factory = await readFactoryJson<{ agents: { toolLabels: Record<string, string> } }>('constants.json')
  toolLabels = factory.agents.toolLabels
  session = await launchElectronSession('global-config-conversation-real')
  // 全局助手是列表页缺省代理；通用代理供对话驱动的全局能力/工作流节点复用
  await seedRealModelConfig(session, target, { agentIds: ['global', 'novel-general'] })
  panel = await openGlobalPanel(session.page)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.beforeEach(async () => {
  test.skip(!target, '未解析到 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID 未注入）')
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('CFG-1 对话创建多文件技能并全局可用，落盘与清单逐项可复核', async () => {
  const { page } = session
  const createPrompt = [
    `请调用 manage_skills 工具创建一个技能。`,
    `operation=create，id=${SKILL_ID}，projectKind=common，name=${SKILL_NAME}，description=对话配置验收技能。`,
    `content 写 SKILL.md 正文，正文里要求：先 read 技能包内的 references/checklist.md，再 run_skill_script 执行 scripts/token.mjs。`,
    `files 参数逐字使用下面两项（path 相对技能包根，不要放进 content）：`,
    `[`,
    `  {"path":"references/checklist.md","content":"# 验收清单\\n\\n- ${CHECKLIST_LINE}\\n- 令牌由 scripts/token.mjs 输出\\n"},`,
    `  {"path":"scripts/token.mjs","content":"console.log('${TOKEN}')\\n"}`,
    `]`,
    `不要传 bindAgentIds（通用技能由全局助手自动使用）。创建后只简短确认即可。`,
  ].join('\n')
  await sendMessage(panel, createPrompt)

  // 只认在途卡（终态卡收成单行回执后预览不再渲染，按文案定位会误命中上一张卡的摘要）
  const card = panel.locator('.action-card:not(.action-card-settled)').filter({ hasText: SKILL_ID })
  await waitForRowWithQuestions(card, panel, 300_000)
  await expect(card.locator('.action-card-status')).toHaveText('待确认', { timeout: 30_000 })
  await expect(card).toContainText('附加文件：2 个')
  await shot(page, '01-create-skill-card.png')

  await confirmActionCard(card, 180_000)
  await waitTurnIdle(panel)
  await shot(page, '02-create-skill-done.png')

  // 磁盘复核：主文件 + 多文件结构 + scripts 清单声明 + 绑定
  const skillDir = join(inkmindDir(), 'skills', SKILL_ID)
  await expect.poll(() => existsSync(join(skillDir, 'SKILL.md')), { timeout: 30_000 }).toBe(true)
  expect(await readFile(join(skillDir, 'references', 'checklist.md'), 'utf-8')).toContain(CHECKLIST_LINE)
  expect(await readFile(join(skillDir, 'scripts', 'token.mjs'), 'utf-8')).toContain(TOKEN)
  const manifest = JSON.parse(await readFile(join(skillDir, 'skill.json'), 'utf-8')) as { scripts?: Array<{ path: string }> }
  expect(manifest.scripts, 'scripts/token.mjs 必须写进 skill.json 声明').toEqual([{ path: 'scripts/token.mjs' }])
  // 通用技能创建即对全局助手可用（领域通用代理恒用本领域全部已启用技能，无需显式绑定）
  const globalSkillIds = await page.evaluate(async () => {
    const bridge = window as unknown as {
      inkmind: { skills: { forAgent: (data: { agentId: string }) => Promise<{ skills: Array<{ id: string }> }> } }
    }
    return (await bridge.inkmind.skills.forAgent({ agentId: 'global' })).skills.map(skill => skill.id)
  })
  expect(globalSkillIds, '通用技能必须对全局助手自动可用').toContain(SKILL_ID)
})

test('CFG-2 对话把技能绑定到另一个代理（绑定表全量替换语义）', async () => {
  await sendMessage(panel, [
    `请调用 manage_skills 工具，operation=bind，把内置代理 novel-research 的技能绑定设为`,
    `只包含 ${SKILL_ID}（agentId=novel-research，skillIds 传 ["${SKILL_ID}"]）。`,
    `在同一回合直接调用工具建出确认卡（绑定清单会在卡片预览里展示），不要只回复文字、也不要停下来等我再次确认。`,
  ].join('\n'))
  // 只认在途卡（终态卡收成单行回执后预览不再渲染，按文案定位会误命中上一张卡的摘要）
  const card = panel.locator('.action-card:not(.action-card-settled)').filter({ hasText: SKILL_ID })
  await waitForRowWithQuestions(card, panel, 300_000)
  await confirmActionCard(card, 120_000)
  await waitTurnIdle(panel)
  expect((await skillBindings())['novel-research'] ?? []).toEqual([SKILL_ID])
})

test('CFG-3 对话配置工具权限：绑定表全量替换，未列入者对代理完全不可见', async () => {
  const researchAgentId = 'novel-research'
  const before = await toolBindings()
  const researchTools = before[researchAgentId] ?? []
  expect(researchTools.length, '出厂 novel-research 代理应有工具绑定').toBeGreaterThan(0)
  const wanted = ['read', 'write', 'count_words']

  await sendMessage(panel, [
    `请调用 update_tool_bindings 工具，把代理 ${researchAgentId} 的工具权限设为只有这三个工具：`,
    `agentId=${researchAgentId}，toolNames=["read","write","count_words"]（全量替换语义）。`,
    `执行前先向用户复述要设置的工具清单。`,
  ].join('\n'))
  // 只认在途卡（终态卡收成单行回执后预览不再渲染，按文案定位会误命中上一张卡的摘要）
  const card = panel.locator('.action-card:not(.action-card-settled)').filter({ hasText: researchAgentId })
  await waitForRowWithQuestions(card, panel, 300_000)
  await expect(card).toContainText('工具权限：3 个')
  await shot(session.page, '03-tool-bindings-card.png')
  await confirmActionCard(card, 120_000)
  await waitTurnIdle(panel)

  const after = await toolBindings()
  expect(after[researchAgentId] ?? [], 'novel-research 必须拿到请求过的工具').toEqual(expect.arrayContaining(wanted))
  // 未列入者对代理完全不可见：出厂清单里的其它工具必须从该代理绑定里消失
  for (const removed of researchTools.filter(tool => !wanted.includes(tool))) {
    expect(after[researchAgentId] ?? [], `未列入的工具必须对 novel-research 不可见：${removed}`).not.toContain(removed)
  }
  // 绑定表是全量替换：收窄后的清单不得比请求的多出出厂工具
  expect((after[researchAgentId] ?? []).length).toBeLessThanOrEqual(wanted.length + 2)
})

test('CFG-4 对话写入 MCP 服务器配置（确认后落盘并热重载）', async () => {
  const mcpContent = JSON.stringify({
    servers: {
      [MCP_SERVER_NAME]: { command: 'npx', args: ['-y', 'e2e-demo-mcp-server'], disabled: true },
    },
  })
  await sendMessage(panel, [
    `请调用 update_mcp_config 工具写入 MCP 服务器配置。`,
    `content 是下面这段完整 JSON 文本（逐字使用）：`,
    mcpContent,
    `写入前先向用户复述要配置的服务器清单。`,
  ].join('\n'))
  // 只认在途卡（终态卡收成单行回执后预览不再渲染，按文案定位会误命中上一张卡的摘要）
  const card = panel.locator('.action-card:not(.action-card-settled)').filter({ hasText: MCP_SERVER_NAME })
  await waitForRowWithQuestions(card, panel, 300_000)
  await confirmActionCard(card, 120_000)
  await waitTurnIdle(panel)

  const settingsPath = join(inkmindDir(), 'settings.yaml')
  const text = await readFile(settingsPath, 'utf-8')
  expect(text, 'MCP 配置必须落进工作空间 settings.yaml').toContain(MCP_SERVER_NAME)
  expect(text).toContain('inkmind-mcp')
})

test('CFG-5 对话创建小说：目录结构落盘且列表卡片出现', async () => {
  await sendMessage(panel, [
    `请调用 create_novel 工具创建一本新小说。`,
    `name=${NOVEL_NAME}，author=验收。`,
    `创建后只简短确认书名即可，不要做别的事。`,
  ].join('\n'))
  // 只认在途卡（终态卡收成单行回执后预览不再渲染，按文案定位会误命中上一张卡的摘要）
  const card = panel.locator('.action-card:not(.action-card-settled)').filter({ hasText: NOVEL_NAME })
  await waitForRowWithQuestions(card, panel, 300_000)
  await confirmActionCard(card, 180_000)
  await waitTurnIdle(panel)

  // 小说目录与登记记录
  const config = JSON.parse(await readFile(session.configFile, 'utf-8')) as { novels: Array<{ name: string; path: string }> }
  const record = config.novels.find(novel => novel.name === NOVEL_NAME)
  expect(record, '新书必须登记进小说列表').toBeTruthy()
  expect(existsSync(join(record!.path, '正文'))).toBe(true)
  expect(existsSync(join(record!.path, '设计'))).toBe(true)
  // 列表卡片可见
  await expect(session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME })).toBeVisible({ timeout: 30_000 })
  await shot(session.page, '04-create-novel.png')
})

test('CFG-10 对话用工作空间级能力工具读设置 / 列技能 / 列插件（MCP 同源能力）', async () => {
  await sendMessage(panel, [
    `请调用 get_settings 工具读取工作空间设置（namespace=writing），`,
    `再调用 list_skills 工具列出技能（withTree=false），`,
    `然后调用 list_plugins 工具列出已装插件。`,
    `把这三样的结果简短汇总给我。`,
  ].join('\n'))
  await waitTurnIdle(panel, 300_000)
  // 工具轨迹是权威证据：三个能力工具都要真调用且成功；已结束整轮过程折叠在「已完成」控件下，展开后断言
  await expandChatProcess(panel)
  for (const name of ['get_settings', 'list_skills', 'list_plugins']) {
    const row = panel.locator('.tool-row[data-state="ok"]').filter({ hasText: toolLabels[name] }).last()
    await expect(row, `必须出现成功的「${toolLabels[name]}」工具行`).toBeVisible({ timeout: 120_000 })
  }
})

test('CFG-11 对话改设置段：变更类能力先建确认卡，用户确认后落盘', async () => {
  await sendMessage(panel, [
    `请调用 set_setting 工具把工作空间的「写作参数」段改成章节字数区间 2000 到 2800 字`,
    `（namespace=writing，section={"chapterWords":{"min":2000,"max":2800}}）。`,
  ].join('\n'))
  // 只认在途卡（终态卡收成单行回执后预览不再渲染）
  const card = panel.locator('.action-card:not(.action-card-settled)').filter({ hasText: 'writing' })
  await waitForRowWithQuestions(card, panel, 300_000)
  await expect(card).toContainText('设置段：writing')
  await confirmActionCard(card, 120_000)
  await waitTurnIdle(panel)
  const stored = JSON.parse(await readFile(join(inkmindDir(), 'writing-params.json'), 'utf-8')) as {
    schemaVersion?: number
    params?: Record<string, { min: number; max: number }>
  }
  expect(stored.schemaVersion).toBe(1)
  expect(stored.params?.['novel.chapterWords']).toEqual({ min: 2000, max: 2800 })
})

test('CFG-9 全程无渲染进程报错', async () => {
  const meaningful = session.consoleErrors.filter(error => !/source map|Sourcemap|DevTools|favicon/i.test(error))
  if (meaningful.length) console.log('[UI-ERRORS]', JSON.stringify(meaningful, null, 1))
  expect(meaningful).toEqual([])
})
