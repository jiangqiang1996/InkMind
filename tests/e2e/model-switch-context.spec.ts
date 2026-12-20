/**
 * 同一会话内切换模型的上下文连续性 E2E（provider 真实模型）：
 * 使用 A 模型对话之后，切换 B 模型继续对话，B 模型能够感知之前的所有上下文。
 *
 * 会话临时模型覆盖不改变持久会话键，历史经 dsh 持久会话 resume 延续。本 spec 验证真实
 * 链路的可观察结果：B 的回复内容正确引用 A 轮注入的唯一暗号。
 *
 * A 来自默认 INKMIND_TEST_LLM_* provider 档位，B 来自 INKMIND_TEST_CUSTOM_* 档位；两者均
 * 由环境变量注入，仓内不留上游模型 id 或凭据。缺少任一档位时整组跳过，不删除连续性覆盖。
 *
 * 证据链（每轮三重）：回复内容 + 用量条 `.context-usage-model` 实际调用标签 + 主进程
 * `provider=<供应商 id> model=<模型 id>` 装配留痕；截图落盘存证。
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, e2eResultsRoot, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI } from './helpers/workspace'
import { probeEnvProviderProfile, probeRealModel, providerProfileTarget, readEnvProviderProfile, resolveRealModelTarget, type RealModelTarget } from '../helpers/model-preflight'
import { seedRealModelConfig } from './helpers/real-model'

test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)

let modelA: RealModelTarget | null = null
let modelB: RealModelTarget | null = null
const NOVEL_NAME = '模型换模上下文探针'

let session: ElectronSession
let workspace: Page
let providerReachable = false
/** 预检判否原因（跳过文案，避免把限流误报成离网）。 */
let providerSkipReason = ''
/** T2 实际选中的 B 模型（完整引用与短 id）：断言与截图命名共用 */
let modelBRef = ''
let modelBShortId = ''
/** 每次运行唯一的对话暗号（运行间隔离；连续串避免模型复述时插入分隔符） */
const cipher = `紫曜石${1000 + Math.floor(Math.random() * 9000)}`

/** 截图证据：产物根常量定位（e2eResultsRoot）+ testInfo.attach 双落点 */
async function shot(name: string, page: Page, testInfo: { attach(name: string, options: { body: Buffer; contentType: string }): Promise<void> }): Promise<void> {
  const dir = join(e2eResultsRoot, 'model-switch-context')
  await mkdir(dir, { recursive: true })
  const body = await page.screenshot()
  await writeFile(join(dir, name), body)
  await testInfo.attach(name, { body, contentType: 'image/png' })
}

/** 主进程日志检索（装配留痕断言用）：日志按日落盘在 <工作空间>/logs，批量刷盘故循环重读收敛 */
async function appLogHas(pattern: RegExp, timeoutMs = 20_000): Promise<boolean> {
  const dir = join(session.workspaceRoot, 'logs')
  for (let attempt = 0; attempt < Math.ceil(timeoutMs / 500); attempt++) {
    try {
      for (const name of await readdir(dir)) {
        if (pattern.test(await readFile(join(dir, name), 'utf-8'))) return true
      }
    } catch { /* 日志文件尚在创建：继续轮询 */ }
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, 500)
    await promise
  }
  return false
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 发送一轮对话并等待任务收口（send-btn 回归 = 空闲）；偶发限流错误重试一次，返回最终回复定位器 */
async function sendAndWaitReply(panel: Locator, text: string): Promise<Locator> {
  const input = panel.locator('.chat-textarea textarea')
  await expect(input).toBeEnabled({ timeout: 30_000 })
  await input.fill(text)
  await panel.locator('.send-btn').click()
  const reply = workspace.locator('.chat-message.assistant').last()
  await expect(reply).toBeVisible({ timeout: 180_000 })
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 240_000 })
  // provider 额度偶发限流：一次重试后仍失败即判失败（不静默放行）
  if (await reply.locator('.error-hint').count() > 0) {
    await reply.locator('.retry-btn').click()
    await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 240_000 })
  }
  await expect(reply.locator('.error-hint')).toHaveCount(0)
  return reply
}

test.beforeAll(async () => {
  modelA = await resolveRealModelTarget()
  const customProfile = readEnvProviderProfile('INKMIND_TEST_CUSTOM_')
  modelB = customProfile ? providerProfileTarget(customProfile, 'real-test-custom') : null
  if (!modelA || !modelB) {
    providerSkipReason = '换模上下文验收需要两组 provider 档位：INKMIND_TEST_LLM_* 与 INKMIND_TEST_CUSTOM_*'
  } else if (modelA.modelId === modelB.modelId) {
    providerSkipReason = '换模上下文验收要求 A/B 为不同模型（两组 provider 档位的 MODEL_ID 不能相同）'
  } else {
    const [probeA, probeB] = await Promise.all([
      probeRealModel(),
      probeEnvProviderProfile(customProfile!),
    ])
    providerReachable = probeA.ready && probeB.ready
    providerSkipReason = !probeA.ready ? probeA.reason : probeB.reason
  }
  if (!providerReachable) {
    console.log('[model-switch-context] provider 预检未过，真实对话用例将跳过：', providerSkipReason)
    return
  }

  const workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-model-switch-'))
  await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
  session = await launchElectronSession('model-switch-context', { workspaceRoot })
  await seedRealModelConfig(session, modelB!)
  await seedRealModelConfig(session, modelA!, { agentIds: ['novel-general'] })
})

test.afterAll(async () => {
  if (session) await closeElectronSession(session)
})

test('A 模型首轮对话：注入唯一暗号，本轮实际调用 provider A', async ({}, testInfo) => {
  test.skip(!providerReachable, providerSkipReason || 'provider 模型目标不可用')

  await createNovelViaUI(session.page, NOVEL_NAME)
  const novelWindow = session.app.waitForEvent('window', { timeout: 30_000 })
  await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).first().click()
  workspace = await novelWindow
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 30_000 })
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  const panel = workspace.locator('.workspace-panel.open')

  // 默认绑定生效：会话模型位展示 A（生效模型预览派生，目录元数据有界等待）。
  const modelALabel = (await workspace.evaluate(async () => {
    const bridge = window as unknown as {
      inkmind: { settings: { modelList(): Promise<{ models: Array<{ id: string; label?: string }> }> } }
    }
    return (await bridge.inkmind.settings.modelList()).models
  })).find(model => model.id === modelA!.bindingModelId)?.label ?? modelA!.modelId
  await expect(panel.locator('.session-model-select')).toContainText(modelALabel, { timeout: 30_000 })

  const reply = await sendAndWaitReply(panel, `我们本次对话的暗号是「${cipher}」。请只回复一句：已记住暗号。不要执行任何其他操作。`)
  expect((await reply.locator('.message-content').allTextContents()).join('').trim().length).toBeGreaterThan(0)

  // 本轮实际调用 = A：用量条标签（context_usage 携带的模型短 id）+ 主进程装配留痕双证据
  await expect(workspace.locator('.context-usage-model').first()).toContainText(modelA!.modelId, { timeout: 30_000 })
  const providerA = modelA!.bindingModelId.split(':')[0]
  expect(await appLogHas(new RegExp(`provider=${escapeRegExp(providerA)} model=${escapeRegExp(modelA!.modelId)}[^\\n]*绑定级=`))).toBe(true)
  await shot('turn1-model-a.png', workspace, testInfo)
})

test('B 模型同会话接管：切换后感知 A 轮全部上下文（复述暗号）', async ({}, testInfo) => {
  test.skip(!providerReachable, providerSkipReason || 'provider 模型目标不可用')

  const panel = workspace.locator('.workspace-panel.open')
  const assistantCountBefore = await workspace.locator('.chat-message.assistant').count()

  // provider 模型清单（主进程 MODEL_LIST 同源）：B 候选按完整引用与 label 精确取，不解析下拉文本。
  const providerModels = await workspace.evaluate(async () => {
    // e2e node 上下文不含渲染层 Window 桥声明（src/inkmind-api.d.ts 不在测试 tsconfig），
    // 按已知桥契约收窄为命名常量，仅消费 settings.modelList
    const bridge = window as unknown as {
      inkmind: { settings: { modelList(): Promise<{ models: Array<{ id: string; label?: string }> }> } }
    }
    const result = await bridge.inkmind.settings.modelList()
    return result.models
      .filter(model => typeof model.id === 'string' && (model.id.startsWith('real-test:') || model.id.startsWith('real-test-custom:')))
      .map(model => ({ id: model.id, label: model.label || model.id.slice(model.id.indexOf(':') + 1) }))
  })
  expect(providerModels.some(model => model.id === modelA!.bindingModelId)).toBe(true)
  expect(providerModels.some(model => model.id === modelB!.bindingModelId)).toBe(true)

  // 不新建会话、不切代理、不清空：仅切换会话临时模型覆盖（持久会话键不变）
  const select = panel.locator('.session-model-select')
  await expect(select).toBeEnabled({ timeout: 30_000 })
  await select.click()
  const optionEls = workspace.locator('.n-base-select-option')
  await expect.poll(async () => optionEls.count(), { timeout: 30_000 }).toBeGreaterThan(1)
  const renderedTexts = (await optionEls.allTextContents()).map(text => text.trim())

  // B 固定取第二环境档位；按实际渲染标签点击，兼容供应商展示名前缀。
  const chosen = providerModels.find(model => model.id === modelB!.bindingModelId)
  if (!chosen || !renderedTexts.some(text => text.endsWith(` / ${chosen.label}`))) {
    throw new Error(`下拉实渲染选项中无 provider B（渲染 ${renderedTexts.length} 项：${renderedTexts.join('｜').slice(0, 300)}）`)
  }
  modelBRef = chosen.id
  modelBShortId = modelB!.modelId

  await optionEls.filter({ hasText: new RegExp(` / ${escapeRegExp(chosen.label)}$`) }).first().click()
  await expect(select).toContainText(chosen.label, { timeout: 15_000 })
  await shot('turn2-switched-to-b.png', workspace, testInfo)

  const reply = await sendAndWaitReply(panel, '我们本次对话的暗号是什么？请只回复暗号本身，不要有其他文字，不要执行任何其他操作。')

  // 新回复而非复用旧轮：assistant 消息数增长
  expect(await workspace.locator('.chat-message.assistant').count()).toBeGreaterThan(assistantCountBefore)
  // 核心断言：B 复述出只在 A 轮出现过的暗号（空白归一容忍排版差异；暗号本身必须连续完整）
  const replyText = (await reply.locator('.message-content').allTextContents()).join('').replace(/\s+/g, '')
  expect(replyText, `B 模型（${modelBShortId}）回复未包含 A 轮暗号「${cipher}」，实际回复：${replyText.slice(0, 200)}`).toContain(cipher)

  // 本轮实际调用 = B：用量条标签换轨 + 主进程装配留痕；同一会话两轮日志并存即「换模型续聊历史不断」的路由侧证据
  const usageLabel = workspace.locator('.context-usage-model').first()
  await expect(usageLabel).toContainText(modelBShortId, { timeout: 30_000 })
  await expect(usageLabel).not.toContainText(modelA!.modelId)
  const providerB = modelB!.bindingModelId.split(':')[0]
  const providerA = modelA!.bindingModelId.split(':')[0]
  expect(await appLogHas(new RegExp(`provider=${escapeRegExp(providerB)} model=${escapeRegExp(modelBShortId)}[^\\n]*绑定级=`))).toBe(true)
  expect(await appLogHas(new RegExp(`provider=${escapeRegExp(providerA)} model=${escapeRegExp(modelA!.modelId)}[^\\n]*绑定级=`))).toBe(true)
  await shot('turn3-model-b-reply.png', workspace, testInfo)
  console.log(`[model-switch-context] 上下文连续性验证通过：A=${modelA!.bindingModelId} → B=${modelBRef}，暗号「${cipher}」被 B 复述`)
})
