/**
 * 消息操作 e2e（消息操作链路的端到端契约，替换早期 chat-fork-rewind.spec.ts）。
 *
 * 动作集（入口只在用户消息：悬停操作条与右键菜单同源）：
 *   复制 / 编辑 / 重新生成 / 回退 / 分支 —— 首条消息五个动作全部可用；
 *   助手消息只有复制（复制 message.content，深度思考 / 工具卡 / 文件卡不进入剪贴板）。
 * **就地丢弃族**（回退 / 编辑 / 重新生成）= 把目标用户消息及其后内容从视图移除，
 *   dsh 持久会话日志与版本历史原样保留：回退把原文回填输入框（可删可改、不自动发送），
 *   编辑以内联新文本自动重发，重新生成以原文自动重发（同文本新会话上下文）。
 * **分支** = 新建会话（前缀 = 目标消息之前的全部记录）+ 自动切换 + 原文回填新会话输入框；
 *   源会话与磁盘文件完全保留，可随时从会话历史切回。
 * **文件影响面板** = 被丢弃范围含版本化写入（fileChanges.versionId 非空）时先问再动：
 *   默认同时回滚这些文件（逆时间序复用版本仓库，回滚本身可再恢复），或仅丢弃对话保留文件；
 *   分支永不回滚文件；列表窗降级为信息面（本套件在小说窗口验证完整面）。
 *
 * 本套件按设计文档在 mock 车道运行（统一接缝 tests/helpers/model-preflight +
 * 脚本化引擎 tests/helpers/mock-model；`INKMIND_TEST_MODEL_TARGET=mock`）：
 * 「重新生成同文本请求两次」「文件写入回合」「慢速忙碌窗口」都需要脚本化确定性，
 * 非 mock 车道整组 skip 并留因，不伪造脚本能力。
 *
 * 判定纪律：mock 车道不依赖外部网络；控制台异常由 closeElectronSession 统一收口。
 * 整轮证据（链式回填 / 影响面板回滚取舍 / 复制口径）落 tests/e2e/test-results/ 供人工复核。
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'
import { encryptTestSecret } from './helpers/mock-credentials'
import { readFactoryJson } from './fixtures/factory-json'
import { expandChatProcess } from './helpers/chat-process'
import {
  createScriptedModelServer,
  isRateLimitErrorText,
  resolveTestModelLane,
  resolveTestModelTarget,
  seedTestModel,
  type MockModelRequest,
  type RealModelTarget,
  type ScriptedModelServer,
  type ScriptedReply,
} from '../helpers/model-preflight'

test.describe.configure({ mode: 'serial' })
// 预算统一取建书型作用域常量（冷启 + 经 UI 建书 + 工作台首帧门控）
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL_NAME = '消息操作验收小说'

/** mock 回合回执前缀：回执回显用户原文，旧回复是否真的消失可按文本断言 */
const REPLY_PREFIX = 'mock 回执：'

/** 影响面板用例的落盘目标（新建文件 → 回滚后为空文件，见设计 §4.4）与写入内容 */
const IMPACT_ROLLBACK_FILE = '设计/世界设定-回滚.md'
const IMPACT_KEEP_FILE = '设计/世界设定-保留.md'
const IMPACT_CANCEL_FILE = '设计/世界设定-取消.md'
const WRITTEN_WORLD = '被写入的世界设定内容。'

/** 出厂文案与思考标签真源（不手抄字面量：文案/标签改动只动 constants） */
const factory = await readFactoryJson<{
  limits: { thinkOpenTags: string[]; thinkCloseTags: string[] }
  ui: {
    chatMessageActions: {
      copy: string
      copyTitle: string
      busyTitle: string
      rewindDone: string
      branchDone: string
      impactSummary: string
      impactKeptFiles: string
    }
    versionHistory: { rollbackBatchDone: string }
  }
}>('constants.json')
const thinkTags = factory.limits
const UA = factory.ui.chatMessageActions
const VERSION_UI = factory.ui.versionHistory

/** 用户消息四枚动作（悬停条 testid）与右键菜单键（顺序即设计 §7.5） */
const USER_ACTION_TESTIDS = ['edit-msg-btn', 'regenerate-btn', 'rewind-before-btn', 'branch-btn'] as const
const MENU_ACTION_KEYS = ['edit', 'regenerate', 'rewind', 'branch'] as const

let skipReason = ''
let session: ElectronSession | undefined
let workspace: Page | undefined
let mockServer: ScriptedModelServer | undefined
let target: RealModelTarget | null = null

/** 已发过 write 工具调用的提示词（续轮以文本收尾，防工具回执形态漂移导致重复发工具） */
const issuedWrites = new Set<string>()

/** 当前 Electron 会话（用例执行时必已启动；beforeAll 在非 mock 车道提前返回） */
function appSession(): ElectronSession {
  if (!session) throw new Error('Electron 会话尚未启动（本套件仅 mock 车道可执行）')
  return session
}

/**
 * 脚本化模型（mock 车道）：
 * - `【写文件·回滚】/【写文件·保留】/【写文件·取消】` → 先发 write 工具调用（工作空间新建 Markdown），
 *   工具回执后以文本收尾（一轮真实「工具 + 落盘 + 版本快照」回合）；
 * - `【思考】` → think 标签包裹推理 + 正文（复制口径必须排除推理）；
 * - `【慢速】` → 长文本（引擎按标记逐片延时，制造可持续观察的忙碌窗口）；
 * - 其余 → 回执回显用户原文（不同轮回复可按文本区分）。
 */
function scriptedReply(request: MockModelRequest): ScriptedReply | null {
  const prompt = (request.lastUserText.split('\n')[0] ?? '').trim()
  if (request.hasToolResult) return { text: `${REPLY_PREFIX}${prompt}` }
  if (prompt.includes('【写文件·回滚】') || prompt.includes('【写文件·保留】') || prompt.includes('【写文件·取消】')) {
    // 防御工具回执形态漂移：同一提示词只发一次 write，续轮必以文本收尾（不重复发工具）
    if (issuedWrites.has(prompt)) return { text: `${REPLY_PREFIX}${prompt}` }
    issuedWrites.add(prompt)
    const filePath = prompt.includes('【写文件·回滚】')
      ? IMPACT_ROLLBACK_FILE
      : prompt.includes('【写文件·保留】') ? IMPACT_KEEP_FILE : IMPACT_CANCEL_FILE
    return { toolCall: { name: 'write', args: { file_path: filePath, content: WRITTEN_WORLD } } }
  }
  if (prompt.includes('【思考】')) {
    return { text: `${thinkTags.thinkOpenTags[0]}思考原文：这段推理不应进入复制结果${thinkTags.thinkCloseTags[0]}正文回答：复制只取正文。` }
  }
  if (prompt.includes('【慢速】')) return { text: '慢速回合的分段回复。'.repeat(40) }
  return { text: `${REPLY_PREFIX}${prompt}` }
}

async function openWorkspace(): Promise<Page> {
  if (workspace && !workspace.isClosed()) return workspace
  const current = appSession()
  const opened = current.app.waitForEvent('window', { timeout: 30_000 })
  await current.page.locator('.novel-card').first().click()
  const page = await opened
  await expect(page.locator('.workspace-shell')).toBeVisible({ timeout: 30_000 })
  await page.waitForFunction(() => Boolean(window.inkmind), null, { timeout: 20_000 })
  // 右侧对话面板默认收起：展开后才有输入区与消息操作入口
  if (await page.locator('.workspace-panel.open').count() === 0) {
    await page.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(page.locator('.workspace-panel.open')).toBeVisible({ timeout: 15_000 })
  workspace = page
  return page
}

test.beforeAll(async () => {
  const lane = resolveTestModelLane()
  if (lane !== 'mock') {
    skipReason = `消息操作 e2e 按设计文档在 mock 车道运行（当前车道：${lane}；请设置 INKMIND_TEST_MODEL_TARGET=mock）`
    return
  }
  mockServer = await createScriptedModelServer(scriptedReply)
  session = await launchElectronSession('chat-message-actions')
  await createNovelViaUI(session.page, NOVEL_NAME)
  target = await resolveTestModelTarget({ mockServerUrl: mockServer.url })
  if (!target) {
    skipReason = 'mock 引擎未就绪（脚本化模型服务器未给出可用目标）'
    return
  }
  // 播种到当前工作空间：绑定 + mock 供应商条目与主进程真 safeStorage 密文凭据
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(agentDir, { recursive: true })
  await seedTestModel(agentDir, target, plain => encryptTestSecret(appSession().app, plain), { agentIds: ['novel-general'] })
  workspace = await openWorkspace()
})

test.afterAll(async () => {
  try {
    if (session) await closeElectronSession(session)
  } finally {
    await mockServer?.close()
  }
})

/** 每个用例从空会话开始（串行用例共享工作空间，回退/分支状态互不污染）。
 *  面板有历史消息时「新建会话」会弹二次确认，需要点掉确认按钮才算真开新会话。 */
async function freshSession(page: Page): Promise<void> {
  await page.locator('[title="新建会话"]').first().click()
  const dialog = page.getByRole('dialog')
  if (await dialog.count() > 0) {
    await dialog.getByRole('button', { name: '新建会话' }).click()
  }
  await expect(page.locator('.chat-message')).toHaveCount(0, { timeout: 20_000 })
}

/** 输入并发送（含受控输入兜底）：会话刚轮换时受控 n-input 偶发忽略程序化 fill
 *  （按钮保持禁用、输入框回滚为空）；此时改用真实键入路径确保输入进入 Vue 状态 */
async function fillAndSend(page: Page, text: string): Promise<void> {
  const input = page.locator('.chat-input textarea').first()
  await input.waitFor({ state: 'visible', timeout: 20_000 })
  const sendBtn = page.locator('.send-btn').first()
  await input.fill(text)
  if (!(await sendBtn.isEnabled())) {
    await input.click()
    await input.press('Control+a')
    await input.pressSequentially(text)
  }
  await expect(sendBtn).toBeEnabled({ timeout: 10_000 })
  await sendBtn.click()
}

/** 发一轮并等助手回复落定；返回助手文本与错误文本（互斥，二者其一） */
async function sendRound(page: Page, text: string): Promise<{ reply: string; error: string }> {
  const assistants = page.locator('.chat-message.assistant')
  const before = await assistants.count()
  await fillAndSend(page, text)
  await expect(page.locator('.chat-message.user').last()).toContainText(text)
  await expect.poll(async () => assistants.count(), { timeout: 120_000 }).toBeGreaterThan(before)
  // 回合收口：中止钮出现后消失（与 dsh-stack 同口径，回合完成的唯一可靠信号）
  await expect(page.locator('.abort-btn')).toHaveCount(0, { timeout: 120_000 })
  const bubble = assistants.last()
  const error = bubble.locator('.error-hint')
  if (await error.count() > 0) return { reply: '', error: (await error.innerText()).trim() }
  return { reply: (await bubble.innerText()).trim(), error: '' }
}

/** 一轮回合；mock 车道不应出现限流（保留统一接缝的跳过口径） */
async function round(page: Page, text: string): Promise<void> {
  const result = await sendRound(page, text)
  if (result.error) {
    if (isRateLimitErrorText(result.error)) test.skip(true, `模型通道限流：${result.error}`)
    throw new Error(`模型回合失败（非限流，属真实缺陷）：${result.error}`)
  }
  expect(result.reply.length).toBeGreaterThan(0)
}

function userBubbles(page: Page) {
  return page.locator('.chat-message.user')
}

function assistantBubbles(page: Page) {
  return page.locator('.chat-message.assistant')
}

/** 等离散提示出现（文案真源 constants ui.chatMessageActions / ui.versionHistory） */
async function waitToast(page: Page, textFragment: string): Promise<void> {
  await expect(page.locator('.n-message').filter({ hasText: textFragment }).last()).toBeVisible({ timeout: 20_000 })
}

/** 输入框（右栏 ChatInput 的 textarea） */
function composerInput(page: Page) {
  return page.locator('.chat-input textarea').first()
}

/** 打开某条用户消息的右键菜单（菜单为列表级单实例，Teleport 到 body） */
async function openMessageMenu(page: Page, bubble: Locator): Promise<Locator> {
  await bubble.locator('.user-bubble').click({ button: 'right' })
  const menu = page.locator('.chat-message-menu')
  await expect(menu).toBeVisible({ timeout: 10_000 })
  return menu
}

async function closeMessageMenu(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(page.locator('.chat-message-menu')).toBeHidden({ timeout: 10_000 })
}

/** 影响面板文件列表的绝对路径 */
function novelFile(relativePath: string): string {
  return join(novelDir(appSession(), NOVEL_NAME), relativePath)
}

async function readNovelFile(relativePath: string): Promise<string | null> {
  try {
    return await readFile(novelFile(relativePath), 'utf-8')
  } catch {
    return null
  }
}

async function writeEvidence(name: string, content: string): Promise<void> {
  await mkdir(e2eResultsRoot, { recursive: true })
  await writeFile(join(e2eResultsRoot, name), content, 'utf-8')
}

async function systemClipboardText(): Promise<string> {
  return appSession().app.evaluate(({ clipboard }) => clipboard.readText())
}

test.describe('消息操作语义', () => {
  test.beforeEach(() => {
    test.skip(target === null, skipReason || '模型目标未就绪')
  })

  test('MA-1 链式回退：连续回退两次都成功，每次都把原文回填输入框（可手动清空）', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '链式回退第一轮')
    await round(page, '链式回退第二轮')
    await round(page, '链式回退第三轮')
    expect(await userBubbles(page).count()).toBe(3)

    // 首条消息也提供回退（空前缀 = 重置），故三条用户消息各有一枚入口
    const rewinds = page.locator('[data-testid="rewind-before-btn"]')
    await expect(rewinds).toHaveCount(3)

    const input = composerInput(page)
    const prefills: string[] = []

    // 第三轮之前：回退后消息消失 + 原文回填；手动清空草稿
    await rewinds.last().click()
    await waitToast(page, UA.rewindDone)
    await expect.poll(async () => userBubbles(page).count(), { timeout: 20_000 }).toBe(2)
    await expect(input).toHaveValue('链式回退第三轮')
    prefills.push(await input.inputValue())
    await input.fill('')
    await expect(input).toHaveValue('')
    await expect(page.locator('[data-testid="rewind-before-btn"]')).toHaveCount(2)

    // 第二轮之前：同一条会话内再退一次（链式回退，锚点按边界裁剪后仍可用）
    await page.locator('[data-testid="rewind-before-btn"]').last().click()
    await waitToast(page, UA.rewindDone)
    await expect.poll(async () => userBubbles(page).count(), { timeout: 20_000 }).toBe(1)
    await expect(input).toHaveValue('链式回退第二轮')
    prefills.push(await input.inputValue())
    await input.fill('')
    await expect(input).toHaveValue('')
    // 只剩首条消息：它仍可继续回退（不再有「首条无入口」的旧规则）
    await expect(page.locator('[data-testid="rewind-before-btn"]')).toHaveCount(1)

    await writeEvidence('chat-message-actions-chain.json', JSON.stringify({
      lane: target?.lane,
      modelId: target?.modelId,
      usersAfterRewind: await userBubbles(page).count(),
      prefills,
    }, null, 2))
  })

  test('MA-2 首条消息五动作可用：悬停条五枚按钮、右键菜单五项目全部可选；助手无前四枚', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '首条五动作探针')
    await expect(userBubbles(page)).toHaveCount(1)

    const first = userBubbles(page).first()
    await first.hover()
    // 复制（无 testid，按文案）+ 编辑 / 重新生成 / 回退 / 分支四枚 testid 按钮
    await expect(first.locator('.user-actions .msg-action')).toHaveCount(5)
    await expect(first.locator('.user-actions .msg-action').filter({ hasText: UA.copy })).toHaveCount(1)
    for (const testid of USER_ACTION_TESTIDS) {
      await expect(first.locator(`[data-testid="${testid}"]`)).toHaveCount(1)
    }

    // 右键菜单：复制 / 编辑 / 重新生成 / 回退 / 分支，首条全部可选（无置灰）
    const menu = await openMessageMenu(page, first)
    await expect(menu.getByRole('menuitem')).toHaveCount(5)
    await expect(menu.locator('[data-testid="msg-menu-copy"]')).toBeEnabled()
    for (const key of MENU_ACTION_KEYS) {
      await expect(menu.locator(`[data-testid="msg-menu-${key}"]`)).toBeEnabled()
    }
    await closeMessageMenu(page)

    // 助手消息：悬停条只剩复制；右键菜单只有复制项（前四枚动作不存在）
    const assistant = assistantBubbles(page).last()
    await assistant.hover()
    await expect(assistant.locator('.bubble-actions .msg-action')).toHaveCount(1)
    for (const testid of USER_ACTION_TESTIDS) {
      await expect(assistant.locator(`[data-testid="${testid}"]`)).toHaveCount(0)
    }
    await assistant.locator('.ai-bubble').click({ button: 'right' })
    await expect(page.locator('.chat-message-menu')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.chat-message-menu [data-testid="msg-menu-copy"]')).toBeEnabled()
    await expect(page.locator('.chat-message-menu').getByRole('menuitem')).toHaveCount(1)
    for (const key of MENU_ACTION_KEYS) {
      await expect(page.locator(`[data-testid="msg-menu-${key}"]`)).toHaveCount(0)
    }
    await closeMessageMenu(page)
  })

  test('MA-3 编辑重发：内联编辑后以新文本自动重发，旧文本与旧回复消失', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '保留的第一轮')
    await round(page, '将被编辑的问题')
    expect(await userBubbles(page).count()).toBe(2)

    const bubble = userBubbles(page).nth(1)
    await bubble.hover()
    await bubble.locator('[data-testid="edit-msg-btn"]').click()
    const editor = bubble.locator('[data-testid="edit-textarea"]')
    await expect(editor).toBeVisible({ timeout: 10_000 })
    // 进入编辑态即回填原文
    await expect(editor).toHaveValue('将被编辑的问题')
    await editor.fill('编辑后的新问题')
    await bubble.locator('[data-testid="edit-send-btn"]').click()

    // 新文本 + 新回复原位重现；旧问题与旧回复不再保留；轮数不变（2 问 2 答）
    await expect(userBubbles(page).filter({ hasText: '编辑后的新问题' })).toHaveCount(1, { timeout: 30_000 })
    await expect(page.locator('.chat-message').filter({ hasText: '将被编辑的问题' })).toHaveCount(0)
    await expect(page.locator('.chat-message').filter({ hasText: `${REPLY_PREFIX}将被编辑的问题` })).toHaveCount(0, { timeout: 30_000 })
    await expect(page.locator('.abort-btn')).toHaveCount(0, { timeout: 120_000 })
    await expect(userBubbles(page)).toHaveCount(2)
    await expect(assistantBubbles(page)).toHaveCount(2)
    await expect(page.locator('.chat-message').filter({ hasText: `${REPLY_PREFIX}编辑后的新问题` })).toHaveCount(1)

    await writeEvidence('chat-message-actions-edit.txt', (await userBubbles(page).allInnerTexts()).join('\n---\n'))
  })

  test('MA-4 重新生成：输入框不被改动，同一提示词被模型请求两次，用户消息仍是原文一条', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '重新生成计数探针')
    expect(await userBubbles(page).count()).toBe(1)

    const requestsOfProbe = (): number =>
      (mockServer?.requests ?? []).filter(request => request.lastUserText.includes('重新生成计数探针')).length
    await expect.poll(requestsOfProbe, { timeout: 20_000 }).toBe(1)
    const input = composerInput(page)
    await expect(input).toHaveValue('')

    await userBubbles(page).first().hover()
    await userBubbles(page).first().locator('[data-testid="regenerate-btn"]').click()

    // 同文本再次请求（脚本化引擎 requests 计数）；输入框保持原样（不被回填、不被清空处理污染）
    await expect.poll(requestsOfProbe, { timeout: 30_000 }).toBe(2)
    await expect(page.locator('.abort-btn')).toHaveCount(0, { timeout: 120_000 })
    await expect(userBubbles(page)).toHaveCount(1)
    await expect(userBubbles(page).first()).toContainText('重新生成计数探针')
    await expect(assistantBubbles(page)).toHaveCount(1)
    await expect(assistantBubbles(page).last()).toContainText(`${REPLY_PREFIX}重新生成计数探针`)
    await expect(input).toHaveValue('')

    await writeEvidence('chat-message-actions-regenerate.json', JSON.stringify({
      requests: requestsOfProbe(),
      userMessages: await userBubbles(page).allInnerTexts(),
      inputValue: await input.inputValue(),
    }, null, 2))
  })

  test('MA-5 回退 + 回填 + 可删改：原文进输入框且聚焦，清空后可输入新文本正常发送', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '回退前的旧内容')
    await round(page, '将被回退的内容')
    expect(await userBubbles(page).count()).toBe(2)

    await page.locator('[data-testid="rewind-before-btn"]').last().click()
    await waitToast(page, UA.rewindDone)
    await expect.poll(async () => userBubbles(page).count(), { timeout: 20_000 }).toBe(1)
    await expect(page.locator('.chat-message').filter({ hasText: '将被回退的内容' })).toHaveCount(0)
    // 回填 = 原文（不 trim、不加工）+ 聚焦输入框；不自动发送
    const input = composerInput(page)
    await expect(input).toHaveValue('将被回退的内容', { timeout: 20_000 })
    await expect(input).toBeFocused()

    // 可删可改：清空后输入新文本发送成功，从回退点继续
    await input.fill('')
    await fillAndSend(page, '回退后的新内容')
    await expect(userBubbles(page).filter({ hasText: '回退后的新内容' })).toHaveCount(1, { timeout: 30_000 })
    await expect(page.locator('.chat-message').filter({ hasText: '将被回退的内容' })).toHaveCount(0)
    await expect(page.locator('.abort-btn')).toHaveCount(0, { timeout: 120_000 })
    await expect(userBubbles(page)).toHaveCount(2)
    await expect(assistantBubbles(page)).toHaveCount(2)
    await expect(page.locator('.chat-message').filter({ hasText: `${REPLY_PREFIX}回退后的新内容` })).toHaveCount(1)
  })

  test('MA-6 分支（用户消息）：新会话 = 前缀 + 输入框回填，自动切换且原对话保留可切回', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '分支前第一轮')
    await round(page, '分支前第二轮')
    expect(await userBubbles(page).count()).toBe(2)

    // 对第二条用户消息分支：新会话 = 该消息之前的前缀（不含本条），输入框回填本条原文
    const second = userBubbles(page).nth(1)
    await second.hover()
    await second.locator('[data-testid="branch-btn"]').click()
    await waitToast(page, UA.branchDone)

    await expect.poll(async () => userBubbles(page).count(), { timeout: 20_000 }).toBe(1)
    await expect(userBubbles(page).filter({ hasText: '分支前第一轮' })).toHaveCount(1)
    await expect(page.locator('.chat-message').filter({ hasText: '分支前第二轮' })).toHaveCount(0)
    await expect(composerInput(page)).toHaveValue('分支前第二轮', { timeout: 20_000 })

    // 原对话完整保留：历史里两条同名（同首条消息）会话，分支为「当前」，原对话可切回
    await page.locator('[data-testid="chat-history-btn"]').click()
    const history = page.locator('[data-testid="chat-history-list"]')
    const rows = history.locator('.sh-item').filter({ hasText: '分支前第一轮' })
    await expect(rows).toHaveCount(2, { timeout: 10_000 })
    const originalRow = rows.filter({ hasNotText: '当前' })
    await expect(originalRow).toHaveCount(1)
    await originalRow.getByRole('button', { name: '切回' }).click()
    await expect(userBubbles(page)).toHaveCount(2, { timeout: 10_000 })
    await expect(userBubbles(page).filter({ hasText: '分支前第二轮' })).toHaveCount(1)

    await writeEvidence('chat-message-actions-branch-user.txt', (await userBubbles(page).allInnerTexts()).join('\n---\n'))
  })

  test('MA-7 分支（首条消息）：新会话为空 + 输入框回填，发送后正常建会话并打到模型', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '分支首条原文')
    await expect(userBubbles(page)).toHaveCount(1)

    const requestsOfProbe = (): number =>
      (mockServer?.requests ?? []).filter(request => request.lastUserText.includes('分支首条原文')).length
    await expect.poll(requestsOfProbe, { timeout: 20_000 }).toBe(1)

    // 首条消息也可分支：新会话为空（空前缀），原文回填；不自动发送
    await userBubbles(page).first().hover()
    await userBubbles(page).first().locator('[data-testid="branch-btn"]').click()
    await waitToast(page, UA.branchDone)
    await expect(page.locator('.chat-message')).toHaveCount(0, { timeout: 20_000 })
    const input = composerInput(page)
    await expect(input).toHaveValue('分支首条原文', { timeout: 20_000 })
    await expect.poll(requestsOfProbe, { timeout: 5_000 }).toBe(1)

    // 发送回填草稿：新会话首次发送后正常建会话，模型收到同一提示词
    const sendBtn = page.locator('.send-btn').first()
    await expect(sendBtn).toBeEnabled({ timeout: 10_000 })
    await sendBtn.click()
    await expect(userBubbles(page).filter({ hasText: '分支首条原文' })).toHaveCount(1, { timeout: 30_000 })
    await expect.poll(async () => assistantBubbles(page).count(), { timeout: 60_000 }).toBe(1)
    await expect(page.locator('.abort-btn')).toHaveCount(0, { timeout: 120_000 })
    await expect.poll(requestsOfProbe, { timeout: 20_000 }).toBe(2)
  })

  test('MA-8 助手仅复制：无编辑/重新生成/回退/分支，复制内容排除深度思考', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '【思考】请回答')
    const assistant = assistantBubbles(page).last()
    // Harness 默认标准模式：整轮完成后过程折叠、组正文默认收起；展开后校验思考行确实渲染
    await expandChatProcess(assistant)
    await expect(assistant.locator('.reasoning-row')).toContainText('思考原文')

    // 悬停条只有复制；右键菜单只有复制项
    await assistant.hover()
    await expect(assistant.locator('.bubble-actions .msg-action')).toHaveCount(1)
    for (const testid of USER_ACTION_TESTIDS) {
      await expect(assistant.locator(`[data-testid="${testid}"]`)).toHaveCount(0)
    }
    await assistant.locator('.ai-bubble').click({ button: 'right' })
    const menu = page.locator('.chat-message-menu')
    await expect(menu).toBeVisible({ timeout: 10_000 })
    await expect(menu.getByRole('menuitem')).toHaveCount(1)
    await expect(menu.locator('[data-testid="msg-menu-copy"]')).toBeEnabled()
    await closeMessageMenu(page)

    // 复制 = message.content（非思考正文）：系统剪贴板先写哨兵，再断言只拿到正文
    await page.bringToFront()
    expect(await page.evaluate(() => typeof navigator.clipboard?.writeText)).toBe('function')
    await appSession().app.evaluate(({ clipboard }) => clipboard.writeText('MA-8 剪贴板哨兵'))
    await assistant.hover()
    await assistant.locator('.bubble-actions .msg-action').first().click()
    await expect.poll(systemClipboardText, { timeout: 10_000 }).toContain('正文回答')
    const copied = await systemClipboardText()
    expect(copied).not.toContain('思考原文')
    expect(copied).not.toContain('MA-8 剪贴板哨兵')

    await writeEvidence('chat-message-actions-copy.txt', copied)
  })

  test('MA-9a 文件影响面板·同时回滚：面板列出文件，确认后磁盘恢复、对话截断且原文回填', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '影响面板·前置轮')
    await round(page, '【写文件·回滚】请写世界设定')
    expect(await userBubbles(page).count()).toBe(2)

    // 真实「工具 + 落盘 + 版本快照」回合：文件已落盘，助手消息出现文件变更卡
    const filePath = IMPACT_ROLLBACK_FILE
    await expect.poll(() => readNovelFile(filePath), { timeout: 60_000 }).toBe(WRITTEN_WORLD)
    const changeItem = assistantBubbles(page).last().locator('.file-change-item').first()
    await expect(changeItem).toContainText('世界设定-回滚.md')

    // 对该轮的用户消息触发回退：面板先出（此时对话尚未截断）
    await userBubbles(page).nth(1).hover()
    await userBubbles(page).nth(1).locator('[data-testid="rewind-before-btn"]').click()
    const dialog = page.locator('[data-testid="impact-dialog"]')
    await expect(dialog).toBeVisible({ timeout: 20_000 })
    await expect(userBubbles(page)).toHaveCount(2)
    await expect(dialog).toContainText(UA.impactSummary.replace('{messages}', '2').replace('{files}', '1'))
    await expect(page.locator('[data-testid="impact-file-0"]')).toContainText('世界设定-回滚.md')

    // 选「同时回滚」→ 确认：文件恢复（新建文件回滚为空文件，不删除）→ 对话动作继续
    await page.locator('[data-testid="impact-rollback-option"]').click()
    await page.locator('[data-testid="impact-confirm"]').click()
    await expect(dialog).toBeHidden({ timeout: 20_000 })
    await waitToast(page, VERSION_UI.rollbackBatchDone.replace('{restored}', '1'))
    await expect.poll(() => readNovelFile(filePath), { timeout: 30_000 }).toBe('')
    await expect.poll(async () => userBubbles(page).count(), { timeout: 20_000 }).toBe(1)
    await expect(page.locator('.chat-message').filter({ hasText: '【写文件·回滚】' })).toHaveCount(0)
    await expect(composerInput(page)).toHaveValue('【写文件·回滚】请写世界设定', { timeout: 20_000 })

    await writeEvidence('chat-message-actions-impact-rollback.txt', [
      `file=${filePath}`,
      `contentAfterRollback=${JSON.stringify(await readNovelFile(filePath))}`,
      `users=${await userBubbles(page).count()}`,
    ].join('\n'))
  })

  test('MA-9b 文件影响面板·仅丢弃对话：文件保留原样，提示可在版本历史回滚', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '影响面板·保留前置轮')
    await round(page, '【写文件·保留】请写世界设定')
    const filePath = IMPACT_KEEP_FILE
    await expect.poll(() => readNovelFile(filePath), { timeout: 60_000 }).toBe(WRITTEN_WORLD)

    await userBubbles(page).nth(1).hover()
    await userBubbles(page).nth(1).locator('[data-testid="rewind-before-btn"]').click()
    const dialog = page.locator('[data-testid="impact-dialog"]')
    await expect(dialog).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('[data-testid="impact-file-0"]')).toContainText('世界设定-保留.md')

    // 选「保留文件改动，仅丢弃对话」→ 确认：不执行回滚，文件保持写入后的内容
    await page.locator('[data-testid="impact-keep-option"]').click()
    await page.locator('[data-testid="impact-confirm"]').click()
    await expect(dialog).toBeHidden({ timeout: 20_000 })
    await waitToast(page, UA.impactKeptFiles.replace('{files}', '1'))
    await expect.poll(async () => userBubbles(page).count(), { timeout: 20_000 }).toBe(1)
    expect(await readNovelFile(filePath)).toBe(WRITTEN_WORLD)
    await expect(composerInput(page)).toHaveValue('【写文件·保留】请写世界设定', { timeout: 20_000 })

    await writeEvidence('chat-message-actions-impact-keep.txt', [
      `file=${filePath}`,
      `contentAfterKeep=${JSON.stringify(await readNovelFile(filePath))}`,
      `users=${await userBubbles(page).count()}`,
    ].join('\n'))
  })

  test('MA-9c 文件影响面板·取消（Esc 与按钮）：一次按键只关一层，零副作用', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await round(page, '影响面板·取消前置轮')
    await round(page, '【写文件·取消】请写世界设定')
    const filePath = IMPACT_CANCEL_FILE
    await expect.poll(() => readNovelFile(filePath), { timeout: 60_000 }).toBe(WRITTEN_WORLD)
    await expect(userBubbles(page)).toHaveCount(2)

    // Esc 关闭：对话框关闭且页面不受影响（Escape 仲裁只消费一层）；对话与文件零变化
    await userBubbles(page).nth(1).hover()
    await userBubbles(page).nth(1).locator('[data-testid="rewind-before-btn"]').click()
    const dialog = page.locator('[data-testid="impact-dialog"]')
    await expect(dialog).toBeVisible({ timeout: 20_000 })
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(userBubbles(page)).toHaveCount(2)
    expect(await readNovelFile(filePath)).toBe(WRITTEN_WORLD)

    // 取消按钮：同样零副作用（不执行回滚、不截断对话、不回填）
    await userBubbles(page).nth(1).locator('[data-testid="rewind-before-btn"]').click()
    await expect(dialog).toBeVisible({ timeout: 20_000 })
    await page.locator('[data-testid="impact-cancel"]').click()
    await expect(dialog).toBeHidden()
    await expect(userBubbles(page)).toHaveCount(2)
    expect(await readNovelFile(filePath)).toBe(WRITTEN_WORLD)
    await expect(composerInput(page)).toHaveValue('')

    await writeEvidence('chat-message-actions-impact-cancel.txt', [
      `file=${filePath}`,
      `contentAfterCancel=${JSON.stringify(await readNovelFile(filePath))}`,
      `users=${await userBubbles(page).count()}`,
    ].join('\n'))
  })

  test('MA-10 忙碌置灰：流式期间四动作置灰（复制可用），回合结束后恢复', async () => {
    const page = await openWorkspace()
    await freshSession(page)
    await fillAndSend(page, '【慢速】忙碌置灰探针')
    await expect(page.locator('.abort-btn')).toBeVisible({ timeout: 20_000 })
    const bubble = userBubbles(page).last()
    await expect(bubble).toContainText('【慢速】忙碌置灰探针')

    // 悬停条：四枚动作出现但置灰，title 取 busyTitle；复制不受影响
    await bubble.hover()
    for (const testid of USER_ACTION_TESTIDS) {
      const button = bubble.locator(`[data-testid="${testid}"]`)
      await expect(button).toBeVisible()
      await expect(button).toBeDisabled()
      await expect(button).toHaveAttribute('title', UA.busyTitle)
    }
    await expect(bubble.locator('.user-actions .msg-action').filter({ hasText: UA.copy })).toBeEnabled()

    // 右键菜单：复制可用，四动作置灰
    const menu = await openMessageMenu(page, bubble)
    await expect(menu.locator('[data-testid="msg-menu-copy"]')).toBeEnabled()
    for (const key of MENU_ACTION_KEYS) {
      await expect(menu.locator(`[data-testid="msg-menu-${key}"]`)).toBeDisabled()
    }
    await closeMessageMenu(page)

    // 中止本轮（慢速窗口内）→ 空闲后同一入口恢复可点
    await page.locator('.abort-btn').click()
    await expect(page.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
    await bubble.hover()
    for (const testid of USER_ACTION_TESTIDS) {
      await expect(bubble.locator(`[data-testid="${testid}"]`)).toBeEnabled()
    }
    const reopened = await openMessageMenu(page, bubble)
    for (const key of MENU_ACTION_KEYS) {
      await expect(reopened.locator(`[data-testid="msg-menu-${key}"]`)).toBeEnabled()
    }
    await closeMessageMenu(page)
  })
})
