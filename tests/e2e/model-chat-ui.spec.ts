import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, emulateCssViewport, type ElectronSession } from './helpers/electron-session'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readFactoryJson } from './fixtures/factory-json'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'

test.describe.configure({ mode: 'serial' })
// 设置页的每次保存（供应商/模型/绑定）都要校验实时生态目录，上游刷新未落地时单次可达十余秒：
// 本用例串起多次保存，30s 预算会中途被杀（假红）。覆盖度不变，只放宽时间预算
test.setTimeout(120_000)

let AGENT: FactoryAgentLabels
let session: ElectronSession
let workspace: Page

/** UI 等待统一超时常量（与文件其余 5_000/15_000 风格对齐，消除孤立的 4000） */
const UI_WAIT_TIMEOUT = 5_000

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  session = await launchElectronSession('model-chat-ui')
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('设置页可通过图形界面配置供应商、模型和默认绑定', async () => {
  // 应用启动初期设置 hash 可能与首次导航竞态，重试直至设置页出现
  // 交替序列保证每拍都是真实导航：attempt 1 先离开到 '#/'，attempt 2 再回 '#/settings'
  // 时 hash 发生变化（对相同 hash 重复赋值不触发导航），三轮各有完整的等待窗口
  for (let attempt = 0; attempt < 3; attempt++) {
    const targetHash = attempt % 2 ? '#/' : '#/settings'
    await session.page.evaluate((h) => { window.location.hash = h }, targetHash)
    if (await session.page.locator('.settings-layout').waitFor({ state: 'visible', timeout: UI_WAIT_TIMEOUT }).then(() => true).catch(() => false)) break
  }
  await expect(session.page.locator('.settings-layout')).toBeVisible()

  await session.page.locator('.settings-nav-item').filter({ hasText: '供应商配置' }).click()
  await session.page.getByRole('button', { name: '添加供应商' }).click()
  const dialog = session.page.locator('[role="dialog"]').filter({ hasText: '添加供应商' }).first()
  await expect(dialog).toBeVisible()
  // 官方目录为默认接入方式；本用例验证自定义端点链路，显式切到自定义接入
  await dialog.locator('.provider-source .n-radio-button').filter({ hasText: '自定义接入' }).click()
  await expect(dialog.locator('input').first()).toBeVisible()
  await expect.poll(() => dialog.evaluate(element => getComputedStyle(element).transform)).toBe('none')
  const dialogBox = await dialog.boundingBox()
  // Electron 物理改窗下 page.viewportSize() 恒为 null：对话框越界断言改读渲染器真实视口
  const viewport = await session.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
  expect(dialogBox).not.toBeNull()
  expect(dialogBox!.x).toBeGreaterThanOrEqual(0)
  expect(dialogBox!.y).toBeGreaterThanOrEqual(0)
  expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(viewport.width)
  expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(viewport.height)
  // 语义定位（ProviderFormDialog.vue 的 placeholder）：不依赖输入框位置索引；
  // API 类型选择器限定在表单内（同页可能存在其它 n-select，不得裸取 first）
  await dialog.getByPlaceholder('供应商名称').fill('图形测试供应商')
  await dialog.getByPlaceholder('请输入 API Key').fill('test-key')
  await dialog.getByPlaceholder('https://api.example.com/v1').fill('https://example.com/v1')
  await dialog.locator('.provider-form .n-base-selection').first().click()
  await session.page.locator('.n-base-select-option').filter({ hasText: 'OpenAI 对话补全' }).click()
  // 高级配置默认折叠：展开后再填 JSON（折叠态内容不入 DOM）
  await dialog.locator('.advanced-collapse .n-collapse-item__header').click()
  const advancedConfig = dialog.locator('.advanced-collapse textarea')
  await expect(advancedConfig).toBeVisible()
  await expect(advancedConfig).toBeEditable()
  await advancedConfig.fill(JSON.stringify({
    headers: { 'X-Provider': 'test' },
    compat: { supportsDeveloperRole: false },
    modelOverrides: { 'test-model': { contextWindow: 200000 } },
  }))
  await dialog.getByRole('button', { name: '保存' }).click()
  // 保存成功后对话框关闭；隐藏断言自动重试，承担落盘同步职责
  await expect(dialog).toBeHidden()
  await expect(session.page.locator('.provider-list')).toContainText('图形测试供应商')

  const modelsPath = join(session.workspaceRoot, '.inkmind', 'models.json')
  const authPath = join(session.workspaceRoot, '.inkmind', 'local', 'auth.json')
  const modelsAfterProvider = JSON.parse(await readFile(modelsPath, 'utf8')) as {
    providers: Array<{
      id: string
      name: string
      baseUrl: string
      api?: string
      headers?: Record<string, string>
      compat?: { supportsDeveloperRole?: boolean }
      modelOverrides?: Record<string, { contextWindow?: number }>
    }>
  }
  const provider = modelsAfterProvider.providers.find(item => item.name === '图形测试供应商')
  expect(provider?.baseUrl).toBe('https://example.com/v1')
  // 供应商 id 生成规则：provider-${Date.now()}-${randomUUID().slice(0,8)}（src/main/ipc/settings.ts）
  expect(provider?.id).toMatch(/^provider-\d+-[0-9a-f]{8}$/)
  expect(provider?.api).toBe('openai-completions')
  expect(provider?.headers).toEqual({ 'X-Provider': 'test' })
  expect(provider?.compat).toEqual({ supportsDeveloperRole: false })
  expect(provider?.modelOverrides).toEqual({ 'test-model': { contextWindow: 200000 } })
  const encryptedAuth = await readFile(authPath, 'utf8')
  // safeStorage 可用性决定落盘形态：不可用时按 ADR-017 回退 plain: 前缀明文（settings.ts 明示告警，
  // 回退路径由集成测试单独覆盖），分支两侧均有具体断言，不隐含「加密总是可用」的环境假设
  const authValues = Object.values(JSON.parse(encryptedAuth) as Record<string, string>)
  if (authValues.every(v => !v.startsWith('plain:'))) {
    expect(encryptedAuth).not.toContain('test-key')
  } else {
    expect(encryptedAuth).toContain('plain:test-key')
  }

  await session.page.getByRole('button', { name: '添加模型' }).click()
  const modelDialog = session.page.getByRole('dialog', { name: '添加模型' })
  await expect(modelDialog).toBeVisible()
  await modelDialog.getByPlaceholder('请输入模型 ID').fill('test-model')
  await modelDialog.getByPlaceholder('留空使用模型 ID').fill('Test Model')
  await modelDialog.getByRole('button', { name: '添加', exact: true }).click()
  // 保存要校验实时生态目录（MODEL_SAVE），上游刷新未落地时可达十余秒：10s 默认预算会假红
  await expect(modelDialog).toBeHidden({ timeout: 30_000 })

  await session.page.locator('.settings-nav-item').filter({ hasText: '模型与代理绑定' }).click()
  await expect(session.page.locator('#default-model')).toBeEnabled()

  const modelsAfterModel = JSON.parse(await readFile(modelsPath, 'utf8')) as { providers: Array<{ id: string; models?: Array<{ id: string; name: string; contextWindow?: number; maxTokens?: number }> }> }
  const savedProvider = modelsAfterModel.providers.find(item => item.id === provider?.id)
  expect(savedProvider?.models?.some(model => model.name === 'Test Model')).toBe(true)
  const savedModel = savedProvider?.models?.find(model => model.id === 'test-model')
  expect(savedModel).toBeDefined()
  expect(savedModel!.name).toBe('Test Model')
  expect(savedModel!.contextWindow).toBeUndefined()
  expect(savedModel!.maxTokens).toBeUndefined()

  // naive-ui 的 n-select 不是原生 <select>，需要点击展开后选择选项
  const defaultSelect = session.page.locator('#default-model')
  await defaultSelect.click()
  await session.page.locator('.n-base-select-option').filter({ hasText: 'Test Model' }).first().click()
  await expect(session.page.locator('.binding-panel-note')).toContainText('立即保存')

  const bindingsPath = join(session.workspaceRoot, '.inkmind', 'model-bindings.json')
  await expect.poll(() => existsSync(bindingsPath)).toBe(true)
  const bindings = JSON.parse(await readFile(bindingsPath, 'utf8')) as { defaultModelId: string; bindings: Array<{ agentId: string; modelId: string | null }> }
  expect(bindings.defaultModelId).toBe(`${provider?.id}:test-model`)
  // 绑定行数 == 出厂代理清单键数（defaults/constants.json agents.labels 键集派生，单一真源）；
  // settings.ts 顶层 import electron，Playwright Node 上下文无法直接解析，改读出厂文件免字面量漂移
  const factory = await readFactoryJson<{ agents: { labels: Record<string, unknown> } }>('constants.json')
  expect(bindings.bindings).toHaveLength(Object.keys(factory.agents.labels).length)

  // 模型编辑入口（模型标签「编辑」按钮）：改名后 models.json 与默认模型同步迁移（store.updateModel 重命名迁移）
  await session.page.locator('.settings-nav-item').filter({ hasText: '供应商配置' }).click()
  await session.page.locator('.model-tag').filter({ hasText: 'Test Model' }).getByRole('button', { name: '编辑' }).click()
  const editDialog = session.page.getByRole('dialog', { name: '编辑模型' })
  await expect(editDialog).toBeVisible()
  await editDialog.getByPlaceholder('请输入模型 ID').fill('test-model-v2')
  await editDialog.getByRole('button', { name: '保存' }).click()
  // 保存路径要校验实时生态目录（MODEL_SAVE，MODEL_SAVE 侧还需重命名迁移默认绑定）：
  // 上游刷新未落地时单次保存可达十余秒，10s 默认预算会假红
  await expect(editDialog).toBeHidden({ timeout: 30_000 })

  const modelsAfterEdit = JSON.parse(await readFile(modelsPath, 'utf8')) as { providers: Array<{ id: string; models?: Array<{ id: string; name: string }> }> }
  const editedProvider = modelsAfterEdit.providers.find(item => item.id === provider?.id)
  // 磁盘条目 id 为裸 label（main 侧 models.json 形态），与 store 内 `${providerId}:${label}` 形态不同
  expect(editedProvider?.models?.some(model => model.id === 'test-model-v2' && model.name === 'Test Model')).toBe(true)
  expect(editedProvider?.models?.some(model => model.id === 'test-model')).toBe(false)
  const bindingsAfterEdit = JSON.parse(await readFile(bindingsPath, 'utf8')) as { defaultModelId: string }
  expect(bindingsAfterEdit.defaultModelId).toBe(`${provider?.id}:test-model-v2`)
  // 容量覆盖键随改名同步迁移（与绑定同款迁移语义）：contextWindow 覆盖从旧 id 迁到新 id，
  // 不迁移会让 contextWindow=200000 静默失效（预览与运行期按默认 262,144 装配）
  await expect.poll(async () => {
    const after = JSON.parse(await readFile(modelsPath, 'utf8')) as { providers: Array<{ id?: string; modelOverrides?: Record<string, unknown> }> }
    return after.providers.find(item => item.id === provider?.id)?.modelOverrides
  }).toEqual({ 'test-model-v2': { contextWindow: 200000 } })
})

test('工作台对话可选择代理、发送消息并中止进行中的任务', async () => {
  await session.page.evaluate(() => { window.location.hash = '#/' })
  await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
  const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill('图形对话测试小说')
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(session.page.locator('.novel-card')).toContainText('图形对话测试小说')
  const opened = session.app.waitForEvent('window')

  await session.page.locator('.novel-card').filter({ hasText: '图形对话测试小说' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  // 挂载时面板默认打开；若被关闭则用快捷键重新打开
  if (!await workspace.locator('.workspace-panel.open').count()) {
    await workspace.bringToFront()
    await workspace.locator('.canvas-empty-state').click()
    await workspace.keyboard.press('Control+j')
  }
  const panel = workspace.locator('.workspace-panel.open')
  await expect(panel).toBeVisible()
  await panel.locator('.agent-select').click()
  await workspace.locator('.n-base-select-option').filter({ hasText: AGENT['novel-writer'] }).first().click()
  const input = panel.locator('.chat-textarea textarea')
  await expect(input).toBeEnabled()
  await input.fill('请给出一句写作建议')
  await panel.locator('.send-btn').click()
  // 模型服务不可达：任务要么进入流式（可中止），要么以错误收场，两种都验证 UI 状态可恢复。
  // 注意：isVisible 的 timeout 参数被 Playwright 忽略（瞬时探测），必须用 waitFor 真实等待
  const abortButton = panel.locator('.abort-btn')
  const enteredStreaming = await abortButton.waitFor({ state: 'visible', timeout: UI_WAIT_TIMEOUT })
    .then(() => true)
    .catch(() => false)
  if (enteredStreaming) {
    // 中止分支真实执行：点击后中止按钮消失、发送按钮恢复
    await abortButton.click()
    await expect(abortButton).toBeHidden()
  } else {
    // 未进入流式分支必须显式报错（模型服务不可达等）：无流式也无错误即发送链路失效，
    // 不允许空分支假绿
    await expect(panel.locator('.chat-message').last().locator('.error-hint')).toBeVisible({ timeout: 15_000 })
  }
  await expect(panel.locator('.abort-btn')).toHaveCount(0)
  // 任务收口后（中止/报错）activeTaskId 已清空：异任务 taskId 的迟到用量事件按归属守卫丢弃
  //（守卫防止上一任务的收口后迟到事件把读数整体替换为旧 provider/model/tokens）。
  // 页面内先登记投递哨兵，证明事件确实送达渲染层（排除「事件没到」的假绿）后再断言裁决；
  // 任务用量的读数格式化契约（千分位/占比舍入/aria 语义读数）由组件单测 context-usage.spec 钉住，
  // 任务期真链路（SSE usage → 用量条）由 model-preview-usage.spec 的真实流式 mock 承载
  await workspace.evaluate(() => {
    const w = window as unknown as { __usageDelivered?: number }
    w.__usageDelivered = 0
    window.inkmind.agent.onContextUsage(() => { w.__usageDelivered = (w.__usageDelivered ?? 0) + 1 })
  })
  await session.app.evaluate(({ BrowserWindow }, payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('agent:context-usage', payload)
    }
  }, {
    taskId: 'context-e2e',
    provider: 'deepseek',
    model: 'chat',
    contextWindow: 128000,
    inputTokens: 32000,
    cacheReadTokens: 8000,
    outputTokens: 1000,
  })
  await expect.poll(() => workspace.evaluate(() => (window as unknown as { __usageDelivered?: number }).__usageDelivered ?? 0)).toBeGreaterThan(0)
  const usage = panel.locator('.context-usage')
  await expect(usage).toBeVisible()
  // 用量条回落绑定模型预览：容量覆盖（contextWindow 200000）已随改名迁移到 test-model-v2
  await expect(usage).toContainText('0 / 200,000')
  await expect(usage).not.toContainText('40,000')
  // 480px 低于工作台窗口物理下限（windows.minWidth=1280）：溢出断言走 CSS 仿真视口，用后恢复
  await emulateCssViewport(workspace, { width: 480, height: 900 })
  await expect(usage).toBeVisible()
  const usageGeometry = await usage.evaluate((element: HTMLElement) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }))
  expect(usageGeometry.scrollWidth).toBeLessThanOrEqual(usageGeometry.clientWidth)
})
