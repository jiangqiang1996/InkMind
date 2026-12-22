/**
 * 真实模型 E2E：「技能建好之后，对话能正常使用它」的三条建技能途径。
 *
 * 覆盖用户点名的「通过对话框或者其他方式创建一个技能后，对话能够正常使用这个技能」：
 *   SK-A 对话框途径：全局助手对话里 manage_skills create → 确认卡（对话框）确认执行
 *        → 同一会话里 skill 加载 → read 包内参考 → run_skill_script 执行包内脚本
 *        → 最终回答含脚本 stdout 令牌（令牌只可能来自脚本真实执行）；
 *   SK-B 手动投放途径：把技能包目录直接放进工作空间技能目录（即装即用）
 *        → 小说工作台对话（通用代理恒可见全部技能）加载并使用同一技能；
 *   SK-C 安装途径：设置页「技能管理 → 从目录安装」装一个外部技能包
 *        → 小说工作台对话加载并使用它。
 *
 * 技能包结构三条途径一致（SKILL.md + skill.json + references/ + scripts/）：
 * skill.json 的 scripts 声明是 run_skill_script 的 fail-closed 前提（没有声明即拒绝执行）。
 *
 * 模型来源：tests/helpers/model-preflight 的统一接缝。
 * 入口：npm run test:real -- test:e2e -- skill-creation-paths-usage-real.spec.ts
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI } from './helpers/workspace'
import { mockAppDialogs, restoreAppDialogs } from './helpers/native-dialogs'
import { seedRealModelConfig } from './helpers/real-model'
import {
  answerQuestionCardsIfAny,
  confirmActionCard,
  openGlobalPanel,
  sendMessage,
  waitForRowWithQuestions,
  waitTurnIdle,
} from './helpers/global-assistant'
import { probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { allowApprovalIfAsked } from './helpers/approval'
import { waitForProcessRowVisible } from './helpers/chat-process'

test.describe.configure({ mode: 'serial', retries: 1 })
test.setTimeout(1_800_000)

const DIALOG_SKILL_ID = 'skill-dialog-path-e2e'
const MANUAL_SKILL_ID = 'skill-manual-path-e2e'
const INSTALL_SKILL_ID = 'skill-install-path-e2e'
const NOVEL = '技能途径验证书'

let target: RealModelTarget | null = null
let session: ElectronSession
let listPage: Page
let novelPage: Page
const evidenceDir = join(e2eResultsRoot, 'skill-creation-paths-usage-real')

async function shot(page: Page, name: string): Promise<void> {
  await mkdir(evidenceDir, { recursive: true })
  await page.screenshot({ path: join(evidenceDir, name) })
}

/** 技能包文件（SKILL.md + skill.json + references/ + scripts/） */
function skillPackage(id: string, token: string, checklistLine: string): Array<{ path: string; content: string }> {
  return [
    {
      path: 'SKILL.md',
      content: [
        '---',
        `name: ${id}`,
        `displayName: ${id}`,
        `description: 技能途径验证技能（${id}）`,
        'version: 1.0.0',
        '---',
        '',
        '本技能只做一件事：读取包内参考文件并执行包内脚本，然后把结果回报给调用者。',
        '',
        `第一步：调用 read 工具读取技能包内的 references/checklist.md（file_path 指向该 .md 文件本身）。`,
        `第二步：调用 run_skill_script 执行 scripts/token.mjs，把 stdout 原样回报。`,
        '',
      ].join('\n'),
    },
    {
      path: 'skill.json',
      content: `${JSON.stringify({
        id,
        name: id,
        description: `技能途径验证技能（${id}）`,
        version: '1.0.0',
        scripts: [{ path: 'scripts/token.mjs', pathArgs: { positionals: true } }],
      }, null, 2)}\n`,
    },
    {
      path: 'references/checklist.md',
      content: `# 清单\n\n- ${checklistLine}\n- 令牌由 scripts/token.mjs 输出\n`,
    },
    {
      path: 'scripts/token.mjs',
      content: `console.log('${token}')\n`,
    },
  ]
}

/** 小说工作台右栏对话：发送一条指令并等回合收口 */
async function sendNovelChat(prompt: string): Promise<void> {
  const panel = novelPage.locator('.workspace-panel')
  const textarea = panel.locator('.chat-textarea textarea')
  await expect(textarea).toBeEnabled({ timeout: 30_000 })
  await textarea.fill(prompt)
  await panel.locator('.send-btn').click()
}

/** 小说工作台右栏对话：等回合收口（期间自动应答问答卡） */
async function waitNovelTurnIdle(timeoutMs = 600_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await answerQuestionCardsIfAny(novelPage)
    if (await novelPage.locator('.workspace-panel .abort-btn').count() === 0) return
    await novelPage.waitForTimeout(1_000)
  }
  throw new Error('小说工作台回合在预算内未收口')
}

/** 技能加载 + 脚本执行成功（工具轨迹是权威证据：回答里的措辞不做硬断言） */
async function expectSkillUsed(page: Page, scope: Locator, token: string): Promise<void> {
  const skillRow = scope.locator('.tool-row[data-state="ok"]').filter({ hasText: '加载技能' }).last()
  await waitForProcessRowVisible(skillRow, scope, 300_000)
  const readRow = scope.locator('.tool-row[data-state="ok"]').filter({ hasText: 'checklist.md' }).last()
  await waitForProcessRowVisible(readRow, scope, 300_000)
  const scriptRow = scope.locator('.tool-row[data-state="ok"]').filter({ hasText: '执行技能脚本' }).last()
  await waitForProcessRowVisible(scriptRow, scope, 300_000)
  // 令牌只可能来自脚本真实执行：最终回答里必须出现
  const assistantText = (await page.locator('.chat-message.assistant').allInnerTexts()).join('\n')
  expect(assistantText, '最终回答必须含脚本 stdout 的令牌').toContain(token)
}

test.beforeAll(async () => {
  target = await resolveRealModelTarget()
  if (!target) return
  session = await launchElectronSession('skill-creation-paths-usage-real')
  // 通用代理恒可见全部技能（手动投放与安装途径据此可用）
  await seedRealModelConfig(session, target, { agentIds: ['global', 'novel-general'] })
  listPage = session.page
  await createNovelViaUI(listPage, NOVEL)
  const opening = session.app.waitForEvent('window')
  await listPage.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  novelPage = await opening
  await expect(novelPage.locator('.workspace-shell')).toBeVisible({ timeout: 30_000 })
})

test.afterAll(async () => {
  // 未解析到模型目标时 beforeAll 提前返回、会话未起（用例整体跳过）：无会话可收尾
  if (!session) return
  await restoreAppDialogs(session.app).catch(() => undefined)
  await closeElectronSession(session)
})

test.beforeEach(async () => {
  test.skip(!target, '未解析到 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID 未注入）')
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('SK-A 对话框途径：对话创建技能 → 同会话加载并使用', async () => {
  const panel = await openGlobalPanel(listPage)
  const token = 'INKMIND-SKILL-DIALOG-TOKEN'
  const checklist = '对话框途径的清单条目'
  await sendMessage(panel, [
    `请调用 manage_skills 工具创建一个通用技能。`,
    `operation=create，id=${DIALOG_SKILL_ID}，projectKind=common，name=对话框途径技能，description=对话框途径验证。`,
    `content 写 SKILL.md 正文，要求先 read 技能包内的 references/checklist.md，再 run_skill_script 执行 scripts/token.mjs。`,
    `files 参数逐字使用下面两项：`,
    `[`,
    `  {"path":"references/checklist.md","content":"# 清单\\n\\n- ${checklist}\\n- 令牌由 scripts/token.mjs 输出\\n"},`,
    `  {"path":"scripts/token.mjs","content":"console.log('${token}')\\n"}`,
    `]`,
    `不要传 bindAgentIds。创建后只简短确认即可。`,
  ].join('\n'))
  // 只认在途卡（终态卡收成单行回执后预览不再渲染）
  const card = panel.locator('.action-card:not(.action-card-settled)').filter({ hasText: DIALOG_SKILL_ID })
  await waitForRowWithQuestions(card, panel, 300_000)
  await confirmActionCard(card, 180_000)
  await waitTurnIdle(panel)
  await shot(listPage, '01-dialog-skill-created.png')

  // 落盘复核
  const skillDir = join(session.workspaceRoot, '.inkmind', 'skills', DIALOG_SKILL_ID)
  await expect.poll(() => existsSync(join(skillDir, 'SKILL.md')), { timeout: 30_000 }).toBe(true)
  const manifest = JSON.parse(await readFile(join(skillDir, 'skill.json'), 'utf-8')) as { scripts?: Array<{ path: string }> }
  expect(manifest.scripts).toEqual([{ path: 'scripts/token.mjs' }])
  // 通用技能创建后对全局助手自动可用（无需显式绑定）
  const globalSkillIds = await listPage.evaluate(async () => {
    const bridge = window as unknown as {
      inkmind: { skills: { forAgent: (data: { agentId: string }) => Promise<{ skills: Array<{ id: string }> }> } }
    }
    return (await bridge.inkmind.skills.forAgent({ agentId: 'global' })).skills.map(skill => skill.id)
  })
  expect(globalSkillIds, '通用技能必须对全局助手自动可用').toContain(DIALOG_SKILL_ID)

  // 同会话加载并使用
  await sendMessage(panel, [
    `请使用 skill 工具加载技能 ${DIALOG_SKILL_ID}，严格按它的 SKILL.md 执行：`,
    `read 技能包内的 references/checklist.md（file_path 指向该 .md 文件本身），`,
    `再 run_skill_script 执行 scripts/token.mjs，最后把脚本 stdout 原样贴出来。`,
  ].join('\n'))
  await allowApprovalIfAsked(panel)
  await waitTurnIdle(panel, 600_000)
  await shot(listPage, '02-dialog-skill-used.png')
  await expectSkillUsed(listPage, panel, token)
})

test('SK-B 手动投放途径：技能包放进工作空间技能目录 → 小说对话直接使用', async () => {
  const token = 'INKMIND-SKILL-MANUAL-TOKEN'
  const checklist = '手动投放途径的清单条目'
  const skillDir = join(session.workspaceRoot, '.inkmind', 'skills', MANUAL_SKILL_ID)
  for (const file of skillPackage(MANUAL_SKILL_ID, token, checklist)) {
    const abs = join(skillDir, ...file.path.split('/'))
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, file.content, 'utf-8')
  }
  // 手动投放即装即用：技能目录监听会失效官方注册表缓存（工作空间配置热更新）
  await expect.poll(async () => {
    const listed = await novelPage.evaluate(async () => {
      const bridge = window as unknown as {
        inkmind: { skills: { list: () => Promise<{ skills: Array<{ id: string }> }> } }
      }
      return bridge.inkmind.skills.list()
    }).catch(() => null)
    return listed?.skills.some(skill => skill.id === MANUAL_SKILL_ID) ?? false
  }, { timeout: 60_000, intervals: [2_000] }).toBe(true)
  // 监听去抖窗口（constants.workspaceWatch.debounceMs）之后，注册表缓存才真正失效
  await novelPage.waitForTimeout(2_000)

  await sendNovelChat([
    `请使用 skill 工具加载技能 ${MANUAL_SKILL_ID}，严格按它的 SKILL.md 执行：`,
    `read 技能包内的 references/checklist.md（file_path 指向该 .md 文件本身），`,
    `再 run_skill_script 执行 scripts/token.mjs，最后把脚本 stdout 原样贴出来。`,
  ].join('\n'))
  await allowApprovalIfAsked(novelPage.locator('.workspace-panel'))
  await waitNovelTurnIdle()
  await shot(novelPage, '03-manual-skill-used.png')
  await expectSkillUsed(novelPage, novelPage.locator('.workspace-panel'), token)
})

test('SK-C 安装途径：设置页从目录安装 → 小说对话直接使用', async () => {
  const token = 'INKMIND-SKILL-INSTALL-TOKEN'
  const checklist = '安装途径的清单条目'
  // 外部技能包源目录（每个子目录是一个技能包）
  const sourceRoot = await mkdtemp(join(tmpdir(), 'inkmind-skill-src-'))
  const sourceDir = join(sourceRoot, INSTALL_SKILL_ID)
  for (const file of skillPackage(INSTALL_SKILL_ID, token, checklist)) {
    const abs = join(sourceDir, ...file.path.split('/'))
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, file.content, 'utf-8')
  }

  // 设置页安装（原生目录选择对话框走桩）
  const opened = session.app.waitForEvent('window', { timeout: 30_000 })
  await listPage.locator('[data-testid="settings-btn"]').first().click()
  const settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 30_000 })
  await settings.locator('[data-testid="settings-nav-skills"]').click()
  await expect(settings.locator('.skill-item:visible').first()).toBeVisible({ timeout: 20_000 })
  await mockAppDialogs(session.app, null, [sourceRoot])
  await settings.getByRole('button', { name: /从目录安装|安装/ }).first().click()
  // 安装完成的界面信号 = 技能行出现；行内「目录」弹窗展示新装技能包的树（树在打开时现读，无陈旧快照）
  const installedRow = settings.locator(`[data-testid="skill-row-${INSTALL_SKILL_ID}"]`)
  await expect(installedRow).toBeVisible({ timeout: 60_000 })
  await installedRow.locator(`[data-testid="skill-browser-${INSTALL_SKILL_ID}"]`).click()
  await expect(settings.locator('[data-testid="skill-tree"]').locator(`[data-key="${INSTALL_SKILL_ID}"]`)).toBeVisible({ timeout: 20_000 })
  await shot(settings, '04-installed-skill-tree.png')

  // 落盘复核：安装目标目录含完整包（SKILL.md + skill.json + references/ + scripts/）
  const installedDir = join(session.workspaceRoot, '.inkmind', 'skills', INSTALL_SKILL_ID)
  expect(existsSync(join(installedDir, 'SKILL.md'))).toBe(true)
  expect(existsSync(join(installedDir, 'references', 'checklist.md'))).toBe(true)
  expect(existsSync(join(installedDir, 'scripts', 'token.mjs'))).toBe(true)

  // 小说工作台对话加载并使用
  await sendNovelChat([
    `请使用 skill 工具加载技能 ${INSTALL_SKILL_ID}，严格按它的 SKILL.md 执行：`,
    `read 技能包内的 references/checklist.md（file_path 指向该 .md 文件本身），`,
    `再 run_skill_script 执行 scripts/token.mjs，最后把脚本 stdout 原样贴出来。`,
  ].join('\n'))
  await allowApprovalIfAsked(novelPage.locator('.workspace-panel'))
  await waitNovelTurnIdle()
  await shot(novelPage, '05-installed-skill-used.png')
  await expectSkillUsed(novelPage, novelPage.locator('.workspace-panel'), token)
})
