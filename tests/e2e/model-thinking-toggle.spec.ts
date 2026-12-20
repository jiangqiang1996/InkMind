/**
 * 思考变体 e2e（自建供应商 + 显式声明能力的 provider 模型）：全部为**精确变体**，无布尔开关。
 *
 * 四层各验一遍（本文件只断言 UI 态与落盘文件，不断言真实对话）：
 * 1) 供应商页：变体标签**只读展示**（该模型支持哪些变体，不可切换）；
 * 2) 添加/编辑模型：变体列表编辑器声明「变体名 + 发出的常量」（与 OpenCode variants 格式同构，
 *    常量可自由填写，如 ultra/detailed）→ 落 models.json 的 reasoningEfforts；
 * 3) 模型绑定页：标签即选项，选具体变体落 model-bindings.json 的 thinkingLevel；
 * 4) 对话输入区：会话临时变体（不落盘）。
 *
 * 离线可跑：全部模型与能力均由测试供应商显式声明；全程截图经 testInfo.attach 存证。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { mockAuthMap } from './helpers/mock-credentials'

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const OWN_BASE_URL = 'https://opencode.ai/zen/go/v1'
const OWN_MODEL_A = 'own-model-a'
const OWN_MODEL_B = 'own-model-b'
const NEW_MODEL_ID = 'own-model-c'
const LEVEL_AUTO = '默认'
const LEVEL_OFF = '不思考'
const LEVEL_HIGH = '高'
/** 自定义常量：验证「变体发出的常量可自由填写」（不是 low/high 这类固定词） */
const CUSTOM_WIRE = 'ultra'

let session: ElectronSession
let settings: Page
const PROVIDER_MODEL_LABEL = 'go / own-model-c'

async function shot(testInfo: unknown, name: string, page: Page): Promise<void> {
  const info = testInfo as { attach(name: string, options: { body: Buffer; contentType: string }): Promise<void> }
  await info.attach(name, { body: await page.screenshot(), contentType: 'image/png' })
}

/** 在模型下拉里选中某模型的实渲染选项。
 *  供应商模型加入后清单可达数十项（naive-ui 虚拟滚动 + 弹层动画），单击即点易命中上一轮遗留的
 *  选项节点或未渲染的槽位——这里等匹配项可见再点、点后回读选中态，不成则整体重试。 */
async function pickModelOption(page: Page, row: ReturnType<Page['locator']>, modelLabel: string): Promise<void> {
  const select = row.locator('.n-select').first()
  for (let attempt = 0; attempt < 3; attempt++) {
    await select.click()
    const option = page.locator('.n-base-select-option').filter({ hasText: modelLabel }).first()
    try {
      await expect(option).toBeVisible({ timeout: 10_000 })
      await option.click()
    } catch { /* 弹层未展开或选项被回收：下面回读会失败并重试 */ }
    try {
      await expect(select).toContainText(modelLabel, { timeout: 10_000 })
      return
    } catch { /* 未生效：重试 */ }
  }
  throw new Error(`模型下拉选中失败：${modelLabel}`)
}

async function readWorkspaceJson<T>(relative: string): Promise<T> {
  const raw = await readFile(join(session.workspaceRoot, '.inkmind', relative), 'utf-8')
  return JSON.parse(raw) as T
}

/** D 段在显式 provider 模型上实际选中的档位与标签（E 段按它断言）。 */
let chosenProviderLevel = ''
let chosenProviderLevelLabel = ''

/** 点击给定容器内的变体标签（标签即选项；按精确文本匹配，避免「低」命中「最低」） */
async function pickVariant(scope: ReturnType<Page['locator']>, label: string): Promise<void> {
  const chip = scope.locator('.thinking-tag').filter({ hasText: new RegExp(`^${label}$`) }).first()
  await expect(chip).toBeVisible({ timeout: 20_000 })
  await chip.click()
}

test.beforeAll(async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-thinking-level-'))
  await mkdir(join(workspaceRoot, '.inkmind', 'local'), { recursive: true })
  await writeFile(join(workspaceRoot, '.inkmind', 'models.json'), JSON.stringify({
    providers: [{
      id: 'go',
      name: 'go',
      baseUrl: OWN_BASE_URL,
      api: 'openai-completions',
      models: [
        // 变体声明（档位 → 发出常量）：A 含关闭变体且高变体用自定义常量；B 只有单变体（无法关闭）
        { id: OWN_MODEL_A, name: OWN_MODEL_A, reasoningEfforts: { off: null, low: 'low', high: CUSTOM_WIRE } },
        { id: OWN_MODEL_B, name: OWN_MODEL_B, reasoningEfforts: { high: 'high' } },
      ],
    }],
    imageProviders: [],
  }))
  session = await launchElectronSession('thinking-level', { workspaceRoot })
  // 凭据在启动后补写：safeStorage 密文只能由主进程生成（helpers/mock-credentials）
  await writeFile(join(workspaceRoot, '.inkmind', 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, 'go', 'sk-test')), 'utf-8')
  const opened = session.app.waitForEvent('window', { timeout: 30_000 })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 30_000 })
})
test.afterAll(async () => {
  await closeElectronSession(session)
})

test('A 供应商页：变体标签只读展示（该模型支持哪些变体，不可切换）', async ({}, testInfo) => {
  await settings.locator('.settings-nav-item').filter({ hasText: /^供应商配置$/ }).click()
  await expect(settings.locator('.settings-nav-item.active')).toHaveText('供应商配置')

  const ownCard = settings.locator('.provider-card').filter({ hasText: OWN_BASE_URL })
  await expect(ownCard).toHaveCount(1)
  await expect(ownCard.locator('.card-models-label')).toContainText('模型（2）')
  // A 声明了 off/low/high：标签集合 = 默认 + 不思考 + 低 + 高，且全部只读
  // （只读 = 能力徽标 span，不是「整组禁用的单选钮」；无选中态、无 radio 角色）
  const tagsA = ownCard.locator(`.model-tag:has-text("${OWN_MODEL_A}") .model-thinking .thinking-tag`)
  await expect(tagsA).toHaveCount(4)
  await expect(tagsA.filter({ hasText: LEVEL_AUTO })).toBeVisible()
  await expect(tagsA.filter({ hasText: new RegExp(`^${LEVEL_OFF}$`) })).toBeVisible()
  await expect(tagsA.filter({ hasText: new RegExp('^低$') })).toBeVisible()
  await expect(tagsA.filter({ hasText: LEVEL_HIGH })).toBeVisible()
  await expect(tagsA.filter({ hasText: LEVEL_HIGH }).first()).toHaveJSProperty('tagName', 'SPAN')
  await expect(ownCard.locator('.model-thinking [role="radio"]')).toHaveCount(0)
  await expect(ownCard.locator('.model-thinking .thinking-tag.active')).toHaveCount(0)
  // B 只声明 high：没有关闭变体（不思考标签不出现，与「只能思考」的能力事实一致）
  const tagsB = ownCard.locator(`.model-tag:has-text("${OWN_MODEL_B}") .model-thinking .thinking-tag`)
  await expect(tagsB.filter({ hasText: LEVEL_HIGH })).toBeVisible()
  await expect(tagsB.filter({ hasText: new RegExp(`^${LEVEL_OFF}$`) })).toHaveCount(0)

  await settings.screenshot({ path: join(e2eResultsRoot, 'review', '供应商卡-变体标签.png') })
  await shot(testInfo, 'thinking-providers.png', settings)
})

test('B 添加模型：变体列表编辑器声明「变体名 + 自定义常量」→ 落盘并上卡', async ({}, testInfo) => {
  const ownCard = settings.locator('.provider-card').filter({ hasText: OWN_BASE_URL })
  await ownCard.getByRole('button', { name: '添加模型' }).click()
  const dialog = settings.locator('[role="dialog"]').filter({ hasText: '添加模型' }).first()
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.getByPlaceholder('请输入模型 ID').fill(NEW_MODEL_ID)

  // 变体编辑器：初始空态（无变体 = 该模型不支持深度思考），逐条「添加变体」声明
  const editor = dialog.locator('.efforts-editor')
  await expect(editor.locator('.efforts-row')).toHaveCount(0)
  await editor.getByRole('button', { name: '添加变体' }).click()
  await expect(editor.locator('.efforts-row')).toHaveCount(1)
  // 第一行默认档位 = 词表首项（不思考）：常量留空 = 关闭时不发送参数
  await expect(editor.locator('.efforts-row').first().locator('.n-base-selection')).toContainText(LEVEL_OFF)
  // 第二行：选「高」并填自定义常量（不是 low/high 这类固定词）
  await editor.getByRole('button', { name: '添加变体' }).click()
  const secondRow = editor.locator('.efforts-row').nth(1)
  await secondRow.locator('.n-base-selection').click()
  await settings.locator('.n-base-select-option').filter({ hasText: LEVEL_HIGH }).first().click()
  await secondRow.locator('.n-input input').fill(CUSTOM_WIRE)
  await settings.screenshot({ path: join(e2eResultsRoot, 'review', '模型对话框-变体编辑器.png') })
  // 添加模型对话框的主操作是「添加」（编辑态才显示「保存」）
  await dialog.getByRole('button', { name: /^(添加|保存)$/ }).click()
  await expect(dialog).toBeHidden({ timeout: 15_000 })

  // 落盘：变体名（协议档位）+ 自定义常量原样进 reasoningEfforts
  await expect.poll(async () => {
    try {
      const models = await readWorkspaceJson<{ providers: Array<{ id: string; models?: Array<{ id: string; reasoningEfforts?: Record<string, string | null> }> }> }>('models.json')
      return models.providers.find(p => p.id === 'go')?.models?.find(m => m.id === NEW_MODEL_ID)?.reasoningEfforts ?? null
    } catch {
      return 'missing'
    }
  }, { timeout: 20_000 }).toEqual({ off: null, high: CUSTOM_WIRE })

  // 新模型上卡：变体标签只读展示（默认 / 不思考 / 高）
  const newTags = ownCard.locator(`.model-tag:has-text("${NEW_MODEL_ID}") .model-thinking .thinking-tag`)
  await expect(newTags).toHaveCount(3)
  await expect(newTags.filter({ hasText: LEVEL_HIGH }).first()).toHaveJSProperty('tagName', 'SPAN')
  await shot(testInfo, 'thinking-model-variants.png', settings)
})

test('C 绑定面板：默认模型行必选变体；代理未自选模型无变体；自选后变体跟随所选模型', async ({}, testInfo) => {
  await settings.locator('.settings-nav-item').filter({ hasText: /^模型与代理绑定$/ }).click()
  await expect(settings.locator('.settings-nav-item.active')).toHaveText('模型与代理绑定')

  // ① 默认模型行：已有默认模型（保存模型时播种）→ 右侧变体单选就位，
  //    标签集合 = 该默认模型支持的变体，初始值为「默认」
  const defaultRow = settings.locator('.binding-default')
  await expect(defaultRow).toHaveCount(1)
  const defaultThinking = defaultRow.locator('.binding-default-thinking')
  await expect(defaultThinking.locator('.thinking-tag').first()).toBeVisible({ timeout: 30_000 })
  await expect(defaultThinking.locator('.thinking-tag').filter({ hasText: LEVEL_AUTO })).toHaveClass(/active/)
  await expect(defaultThinking.locator('.thinking-tag').filter({ hasText: LEVEL_HIGH })).toBeVisible()
  // 代理行未自选模型：不出现任何变体选项，只有一行「跟随默认模型的变体」说明
  const generalRow = settings.locator('.binding-panel-item').filter({ hasText: '小说通用代理' })
  await expect(generalRow).toHaveCount(1)
  await expect(generalRow.locator('.binding-panel-thinking')).toHaveCount(0)
  await expect(generalRow.locator('.binding-panel-thinking-follow')).toHaveText('跟随默认模型的变体')

  // ② 默认模型行选「高」：默认模型的变体落盘（未自选模型的代理随之）
  await pickVariant(defaultThinking, LEVEL_HIGH)
  await expect.poll(async () => {
    try {
      const persisted = await readWorkspaceJson<{ defaultModelId: string | null; defaultThinkingLevel?: string }>('model-bindings.json')
      return persisted.defaultThinkingLevel ?? null
    } catch {
      return 'missing'
    }
  }, { timeout: 20_000 }).toBe('high')
  await settings.screenshot({ path: join(e2eResultsRoot, 'review', '绑定面板-默认模型变体.png') })

  // ③ 代理自选模型：变体选项跟随所选模型（换成 own-model-b 只有「默认/高」，没有关闭变体）
  await pickModelOption(settings, generalRow, OWN_MODEL_B)
  const thinkingB = generalRow.locator('.binding-panel-thinking')
  await expect(thinkingB.locator('.thinking-tag').first()).toBeVisible({ timeout: 20_000 })
  await expect(thinkingB.locator('.thinking-tag').filter({ hasText: new RegExp('^' + LEVEL_OFF + '$') })).toHaveCount(0)
  await expect(thinkingB.locator('.thinking-tag').filter({ hasText: LEVEL_HIGH })).toBeVisible()

  // ④ 换回 own-model-a 并选「高」：代理级变体落盘；选「默认」删键
  await pickModelOption(settings, generalRow, OWN_MODEL_A)
  const thinking = generalRow.locator('.binding-panel-thinking')
  await expect(thinking.locator('.thinking-tag').first()).toBeVisible({ timeout: 20_000 })
  await pickVariant(thinking, LEVEL_HIGH)
  await expect.poll(async () => {
    try {
      const persisted = await readWorkspaceJson<{ bindings: Array<{ agentId: string; modelId: string | null; thinkingLevel?: string }> }>('model-bindings.json')
      return persisted.bindings.find(b => b.agentId === 'novel-general') ?? null
    } catch {
      return null
    }
  }, { timeout: 20_000 }).toEqual(expect.objectContaining({ modelId: `go:${OWN_MODEL_A}`, thinkingLevel: 'high' }))
  await settings.screenshot({ path: join(e2eResultsRoot, 'review', '绑定面板-变体标签.png') })
  await shot(testInfo, 'thinking-binding-high.png', settings)

  await pickVariant(thinking, LEVEL_AUTO)
  await expect.poll(async () => {
    const persisted = await readWorkspaceJson<{ bindings: Array<{ agentId: string; thinkingLevel?: string }> }>('model-bindings.json')
    const binding = persisted.bindings.find(b => b.agentId === 'novel-general')
    return binding && 'thinkingLevel' in binding ? binding.thinkingLevel : null
  }, { timeout: 20_000 }).toBeNull()
  await shot(testInfo, 'thinking-binding-auto.png', settings)
})

test('D provider 模型绑定：变体选项来自显式能力声明并落盘', async ({}, testInfo) => {
  const generalRow = settings.locator('.binding-panel-item').filter({ hasText: '小说通用代理' })
  await expect(generalRow).toHaveCount(1)
  await pickModelOption(settings, generalRow, PROVIDER_MODEL_LABEL)

  const thinking = generalRow.locator('.binding-panel-thinking')
  await expect(thinking.locator('.thinking-tag').first()).toBeVisible({ timeout: 20_000 })
  // B 段创建的 own-model-c 明确声明 off/high：两个能力都来自 models.json，不依赖内置目录。
  await expect(thinking.locator('.thinking-tag').filter({ hasText: new RegExp(`^${LEVEL_OFF}$`) })).toBeVisible()
  await pickVariant(thinking, LEVEL_HIGH)
  await expect.poll(async () => {
    try {
      const persisted = await readWorkspaceJson<{ bindings: Array<{ agentId: string; modelId: string | null; thinkingLevel?: string }> }>('model-bindings.json')
      return persisted.bindings.find(b => b.agentId === 'novel-general') ?? null
    } catch {
      return null
    }
  }, { timeout: 20_000 }).toEqual(expect.objectContaining({ modelId: `go:${NEW_MODEL_ID}`, thinkingLevel: 'high' }))
  chosenProviderLevel = 'high'
  chosenProviderLevelLabel = LEVEL_HIGH
  await shot(testInfo, 'thinking-binding-provider.png', settings)
})

test('E 会话临时变体：对话输入区可选且不落盘；初始回显生效档位；两窗模型清单同源', async ({}, testInfo) => {
  // 主进程同源：两窗经同一 settings:modelList 通道取数，挂载时序不同也不再分叉
  const fromSettingsWindow = await settings.evaluate(async () => await (window as unknown as { inkmind: { settings: { modelList(): Promise<{ models: Array<{ id: string }> }> } } }).inkmind.settings.modelList())
  const fromListWindow = await session.page.evaluate(async () => await (window as unknown as { inkmind: { settings: { modelList(): Promise<{ models: Array<{ id: string }> }> } } }).inkmind.settings.modelList())
  const sortIds = (models: Array<{ id: string }>): string[] => models.map(m => m.id).sort()
  expect(sortIds(fromListWindow.models)).toEqual(sortIds(fromSettingsWindow.models))
  expect(fromListWindow.models.some(m => m.id.startsWith('go:'))).toBe(true)
  expect(fromListWindow.models.some(m => m.id === `go:${NEW_MODEL_ID}`)).toBe(true)

  // 绑定现状（前三个用例播下）：默认模型带默认级档位 high（C），通用代理自选 provider 模型并选 high（D）
  const bindings = await readWorkspaceJson<{
    defaultModelId: string | null
    defaultThinkingLevel?: string
    bindings: Array<{ agentId: string; modelId: string | null; thinkingLevel?: string }>
  }>('model-bindings.json')
  expect(bindings.defaultThinkingLevel).toBe('high')
  const generalBinding = bindings.bindings.find(b => b.agentId === 'novel-general')
  // 通用代理自选 provider 模型：档位取 D 段实际选中并落盘的档位。
  const expectedGeneralLevel = chosenProviderLevel || 'high'
  expect(generalBinding?.thinkingLevel).toBe(expectedGeneralLevel)
  const expectedGeneralLabel = chosenProviderLevelLabel || LEVEL_HIGH
  // 默认模型的短 id（下拉标签 `${供应商名} / ${模型短 id}`）
  const defaultModelLabel = String(bindings.defaultModelId).split(':')[1]

  // 全局助手面板（全局助手代理未自选模型 → 走默认模型 + 默认级档位 high）
  await session.page.locator('.ga-fab').first().click()
  const gaPanel = session.page.locator('.ga-panel')
  await expect(gaPanel).toBeVisible({ timeout: 20_000 })
  const gaModelRow = gaPanel.locator('.session-model-select')
  const gaThinkingRow = gaPanel.locator('.chat-composer-thinking')
  await expect(gaModelRow).toBeVisible({ timeout: 30_000 })
  await expect(gaThinkingRow).toBeVisible({ timeout: 30_000 })
  // 初始即回显该代理最终生效的模型与档位（不再是「默认」）
  await expect(gaModelRow).toContainText(defaultModelLabel, { timeout: 20_000 })
  await expect(gaThinkingRow.locator('.n-select')).toContainText(LEVEL_HIGH, { timeout: 20_000 })
  await shot(testInfo, 'thinking-ga-effective.png', session.page)

  // 会话临时变体不落盘：交互前后 model-bindings.json 逐字节不变
  const bindingsBefore = await readFile(join(session.workspaceRoot, '.inkmind', 'model-bindings.json'), 'utf-8')
  await gaThinkingRow.locator('.n-select').click()
  const sessionOptions = session.page.locator('.n-base-select-option')
  await expect(sessionOptions.filter({ hasText: new RegExp(`^${LEVEL_AUTO}$`) })).toBeVisible({ timeout: 20_000 })
  // 选「默认」= 清空会话级偏好：展示值回落到生效档位（仍是「高」），绑定文件不动
  await sessionOptions.filter({ hasText: new RegExp(`^${LEVEL_AUTO}$`) }).first().click()
  await expect(gaThinkingRow.locator('.n-select')).toContainText(LEVEL_HIGH, { timeout: 20_000 })
  const bindingsAfter = await readFile(join(session.workspaceRoot, '.inkmind', 'model-bindings.json'), 'utf-8')
  expect(bindingsAfter).toBe(bindingsBefore)
  await shot(testInfo, 'thinking-session-level.png', session.page)
  await session.page.locator('.ga-panel [aria-label="收起面板"]').click()

  // 小说工作空间右侧（通用代理自选 provider 模型 + 绑定档位）：档位行同样回显它自己的生效档位
  await expect(session.page.locator('.novel-list-view')).toBeVisible({ timeout: 20_000 })
  await session.page.getByRole('button', { name: '新建小说' }).first().click()
  const createDialog = session.page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
  await expect(createDialog).toBeVisible()
  await createDialog.getByPlaceholder('可选，留空稍后在工作台命名').fill('思考变体一致性探针')
  await createDialog.getByRole('button', { name: /创建/ }).click()
  await expect(createDialog).toBeHidden({ timeout: 15_000 })
  const novelCard = session.page.locator('.novel-card').filter({ hasText: '思考变体一致性探针' })
  await expect(novelCard).toBeVisible({ timeout: 15_000 })
  const novelWindow = session.app.waitForEvent('window', { timeout: 30_000 })
  await novelCard.click()
  const workspace: Page = await novelWindow
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 30_000 })
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  const panel = workspace.locator('.workspace-panel.open')
  const panelModelRow = panel.locator('.session-model-select')
  const panelThinkingRow = panel.locator('.chat-composer-thinking .n-select')
  await expect(panelModelRow).toBeVisible({ timeout: 30_000 })
  await expect(panelThinkingRow).toBeVisible({ timeout: 30_000 })
  // 自选模型 → 该代理的绑定级档位（未自选的代理才跟随默认模型档位）
  await expect(panelModelRow).toContainText(NEW_MODEL_ID, { timeout: 20_000 })
  await expect(panelThinkingRow).toContainText(expectedGeneralLabel, { timeout: 20_000 })
  await shot(testInfo, 'thinking-novel-level.png', workspace)
  await workspace.close().catch(() => undefined)
})
