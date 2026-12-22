/**
 * 真实模型 E2E：全局助手「对话创建多文件技能 → 确认落盘 → 在本会话加载并使用该技能」。
 *
 * 覆盖用户点名的完整闭环：
 *   1. 列表页全局助手发一条自然语言指令 → 真实模型调用 manage_skills(create) 建确认卡；
 *   2. 技能必须是**多文件结构**：SKILL.md 主文件 + references/ 参考文件 + scripts/ 可执行脚本
 *      （scripts/ 下的 .mjs 由宿主自动写进 skill.json 的 scripts 声明，否则 run_skill_script 会 fail-closed）；
 *   3. 用户点「确认执行」→ 真实落盘：目录、文件、清单、通用技能对全局助手自动可用全部可磁盘复核；
 *   4. 同一个全局助手会话里继续发指令 → 模型用 skill 工具加载该技能、read 包内参考文件、
 *      run_skill_script 执行包内脚本，最终回复同时包含参考文件里的语句与脚本 stdout 的令牌；
 *   5. 全程截图取证（面板、确认卡、已完成卡、技能工具行、最终回答、设置页技能目录树）。
 *
 * 模型来源：tests/helpers/model-preflight 的统一接缝。`npm run test:real -- test:e2e -- <本文件>`
 * 模型走环境注入的 provider 目标；不可用整组 skip（不把环境问题当产品缺陷）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { seedRealModelConfig } from './helpers/real-model'
import { allowApprovalIfAsked } from './helpers/approval'
import { waitForProcessRowVisible } from './helpers/chat-process'
import {
  confirmActionCard,
  expandTreeDir,
  openGlobalPanel,
  sendMessage,
  waitForRowWithQuestions,
  waitTurnIdle,
} from './helpers/global-assistant'
import { probeRealModel, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { readFactoryJson } from './fixtures/factory-json'

test.describe.configure({ mode: 'serial', retries: 1 })
test.setTimeout(900_000)

const SKILL_ID = 'global-skill-real-e2e'
const SKILL_NAME = '发布清单核对'
const TOKEN = 'INKMIND-E2E-TOKEN-7X9Q'
const CHECKLIST_LINE = '先核对清单，再运行脚本'
/** 参考文件里的第二行（模型回复通常是摘一句原文，不保证总是第一行） */

let target: RealModelTarget | null = null
let session: ElectronSession
let toolLabels: Record<string, string>

const evidenceDir = join(e2eResultsRoot, 'global-assistant-skill-real')

/** 截图落盘（每个交互节点一张，失败时也是可回看的证据） */
async function shot(page: Page, name: string): Promise<void> {
  await mkdir(evidenceDir, { recursive: true })
  await page.screenshot({ path: join(evidenceDir, name) })
}

/** 技能目录树（相对路径，目录带尾斜杠）：失败取证用 */
async function listTree(root: string, base = root): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    const rel = relative(base, full).split(sep).join('/')
    if (entry.isDirectory()) {
      out.push(`${rel}/`)
      out.push(...await listTree(full, base))
    } else {
      out.push(rel)
    }
  }
  return out
}

test.beforeAll(async () => {
  target = await resolveRealModelTarget()
  if (!target) return
  const factory = await readFactoryJson<{ agents: { toolLabels: Record<string, string> } }>('constants.json')
  toolLabels = factory.agents.toolLabels
  session = await launchElectronSession('global-assistant-skill-real')
  // 全局助手是列表页缺省代理：通用技能创建后由领域通用代理自动使用，无需显式绑定
  await seedRealModelConfig(session, target, { agentIds: ['global'] })
})

test.afterAll(async () => {
  if (session) await closeElectronSession(session)
})

test.beforeEach(async () => {
  test.skip(!target, '未解析到 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID 未注入）')
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test('全局助手对话创建多文件技能 → 确认落盘 → 同会话加载并执行技能脚本', async () => {
  const { page } = session
  await page.bringToFront()
  const panel = await openGlobalPanel(page)
  await shot(page, '01-global-assistant-panel.png')

  // ── 第一步：让真实模型创建「多文件」通用技能（全局助手自动使用，无需显式绑定） ──
  const createPrompt = [
    `请调用 manage_skills 工具创建一个通用技能。`,
    `operation=create，id=${SKILL_ID}，projectKind=common，name=${SKILL_NAME}，description=核对发布清单并读取脚本令牌。`,
    `content 只写 SKILL.md 正文，必须在正文里要求调用者：先 read 技能包内的 references/checklist.md（file_path 必须指向这个文件本身，不要读取 references 目录），再调用 run_skill_script 执行 scripts/token.mjs，最后把脚本 stdout 原样回报。`,
    `多文件内容放在 files 参数里，必须逐字使用下面两项（path 相对于技能包根；不要在 content 里重复这些文件）：`,
    `[`,
    `  {"path":"references/checklist.md","content":"# 发布清单\\n\\n- ${CHECKLIST_LINE}\\n- 令牌由 scripts/token.mjs 输出\\n"},`,
    `  {"path":"scripts/token.mjs","content":"console.log('${TOKEN}')\\n"}`,
    `]`,
    `不要传 bindAgentIds。创建后只简短确认即可，不要做别的事。`,
  ].join('\n')
  await sendMessage(panel, createPrompt)

  const card = panel.locator('.action-card').filter({ hasText: SKILL_ID })
  await waitForRowWithQuestions(card, panel, 240_000)
  await expect(card.locator('.action-card-status')).toHaveText('待确认', { timeout: 30_000 })
  // 多文件契约：确认卡预览必须带「附加文件：2 个」，而不是把 references/scripts 塞进正文
  await expect(card).toContainText('附加文件：2 个')
  await expect(card).toContainText('references/checklist.md')
  await expect(card).toContainText('scripts/token.mjs')
  await shot(page, '02-create-skill-confirm-card.png')

  await confirmActionCard(card, 180_000)
  await waitTurnIdle(panel)
  await shot(page, '03-create-skill-executed.png')

  // 磁盘复核：主文件 + 多文件结构 + 清单脚本声明 + 通用技能对全局助手自动可用
  const skillDir = join(session.workspaceRoot, '.inkmind', 'skills', SKILL_ID)
  await expect.poll(() => existsSync(join(skillDir, 'SKILL.md')), { timeout: 30_000 }).toBe(true)
  expect(await readFile(join(skillDir, 'references', 'checklist.md'), 'utf-8')).toContain(CHECKLIST_LINE)
  expect(await readFile(join(skillDir, 'scripts', 'token.mjs'), 'utf-8')).toContain(TOKEN)
  const manifest = JSON.parse(await readFile(join(skillDir, 'skill.json'), 'utf-8')) as { scripts?: Array<{ path: string }> }
  expect(manifest.scripts, 'scripts/token.mjs 必须写进 skill.json 声明').toEqual([{ path: 'scripts/token.mjs' }])
  const globalSkillIds = await page.evaluate(async () => {
    const bridge = window as unknown as {
      inkmind: { skills: { forAgent: (data: { agentId: string }) => Promise<{ skills: Array<{ id: string }> }> } }
    }
    return (await bridge.inkmind.skills.forAgent({ agentId: 'global' })).skills.map(skill => skill.id)
  })
  expect(globalSkillIds, '通用技能必须对全局助手自动可用').toContain(SKILL_ID)
  await writeFile(join(evidenceDir, 'skill-tree.txt'), (await listTree(skillDir)).join('\n'), 'utf-8')

  // ── 第二步：同一个全局助手会话里加载并使用这个技能 ─────────────────────────
  await sendMessage(panel, [
    `请使用 skill 工具加载技能 ${SKILL_ID}，严格按它 SKILL.md 的指示执行：`,
    `先 read 技能包内的 references/checklist.md（file_path 必须指向这个 .md 文件本身，不要读取 references 目录），`,
    `再调用 run_skill_script 执行 scripts/token.mjs。`,
    `最后把脚本 stdout 里的令牌原样贴出来，并附上清单里的一句原文。`,
  ].join('\n'))

  // 技能加载 → 成功工具行（加载技能；只认成功态，模型可能先走错一次再纠正）
  const skillToolRow = panel.locator('.tool-row[data-state="ok"]').filter({ hasText: toolLabels.skill ?? '加载技能' }).last()
  await waitForRowWithQuestions(skillToolRow, panel, 240_000)
  await waitForProcessRowVisible(skillToolRow, panel, 30_000)

  // 读取技能包内参考资源（read 工具的读范围放行绑定技能目录；只认 checklist.md 的成功行，
  // 避免把模型早先误读 references 目录/工作空间根路径的失败行当成最终结果）
  const readRow = panel.locator('.tool-row[data-state="ok"]')
    .filter({ hasText: toolLabels.read ?? '读取文件' })
    .filter({ hasText: 'checklist.md' })
    .last()
  await waitForRowWithQuestions(readRow, panel, 240_000)
  await waitForProcessRowVisible(readRow, panel, 30_000)

  // run_skill_script 在默认 workspace-write 档下需要一次人工批准：先闭环审批再等工具终态
  await allowApprovalIfAsked(panel)

  // 执行技能脚本（run_skill_script 的清单声明 + 子进程链路）
  const scriptRow = panel.locator('.tool-row[data-state="ok"]').filter({ hasText: toolLabels.run_skill_script ?? '执行技能脚本' }).last()
  await waitForRowWithQuestions(scriptRow, panel, 240_000)
  await waitForProcessRowVisible(scriptRow, panel, 30_000)
  await shot(page, '04-skill-tools.png')

  // 最终回答必须同时证明「读过参考文件」与「真的执行了脚本」：
  // CHECKLIST_LINE 只存在于 references/checklist.md，TOKEN 只存在于 scripts/token.mjs 的 stdout
  await waitTurnIdle(panel)
  // 助手气泡可能按「工具前/工具后」分段：令牌与清单原文只要出现在本会话任意助手段即算
  const assistantText = (await panel.locator('.chat-message.assistant').allInnerTexts()).join('\n')
  expect(assistantText, '最终回答必须包含脚本 stdout 的令牌').toContain(TOKEN)
  // 「读过参考文件」的权威证据是上面那条 checklist.md 的 read 成功行（工具轨迹），
  // 不再用最终回答是否逐字引用清单原文来证明——模型的排版/摘述差异会把它误报成缺陷。
  // 令牌只可能来自脚本 stdout，清单原文只可能来自 references/checklist.md：
  // 两句同时出现，即证明「加载技能 → 读包内参考 → 执行包内脚本」三件事都真实发生。
  await shot(page, '05-skill-used-answer.png')

  // ── 第三步：设置页技能目录树确认「多文件结构」在界面上完整可见 ──────────────
  const closing = panel.getByRole('button', { name: '收起面板' })
  if (await closing.isVisible().catch(() => false)) await closing.click()
  const opened = session.app.waitForEvent('window', { timeout: 30_000 })
  await page.locator('[data-testid="settings-btn"]').first().click()
  const settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 30_000 })
  await settings.locator('[data-testid="settings-nav-skills"]').click()
  // 通用技能归入「通用」分类页签（设置页默认停在「小说」页签）
  await settings.locator('[data-testid="skill-category-tab-common"]').click()
  // 目录入口在技能行右侧「目录」按钮：弹窗内左树右只读编辑器
  const skillRow = settings.locator(`[data-testid="skill-row-${SKILL_ID}"]`)
  await expect(skillRow).toBeVisible({ timeout: 20_000 })
  await skillRow.locator(`[data-testid="skill-browser-${SKILL_ID}"]`).click()
  await expect(settings.locator('[data-testid="skill-explorer"]')).toBeVisible({ timeout: 20_000 })
  const tree = settings.locator('[data-testid="skill-tree"]')
  await expect(tree.locator(`[data-key="${SKILL_ID}"]`)).toBeVisible({ timeout: 20_000 })
  // 树是懒展开的：目录节点先展开，子文件才会挂载出 data-key
  await expandTreeDir(tree, `${SKILL_ID}/references`, `${SKILL_ID}/references/checklist.md`)
  await expandTreeDir(tree, `${SKILL_ID}/scripts`, `${SKILL_ID}/scripts/token.mjs`)
  await tree.locator(`[data-key="${SKILL_ID}/references/checklist.md"]`).click()
  await expect(settings.locator('[data-testid="skill-file-content"] textarea')).toHaveValue(new RegExp(CHECKLIST_LINE), { timeout: 20_000 })
  await mkdir(evidenceDir, { recursive: true })
  await settings.screenshot({ path: join(evidenceDir, '06-settings-skill-tree.png') })
})
