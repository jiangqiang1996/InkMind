/**
 * 自定义接入 / 获取模型 / 模型测试 E2E。
 *
 * 覆盖添加供应商弹窗的自定义接入模式（接入方式切换、单列字段集、高级区折叠）、
 * 供应商卡「获取模型」弹窗（自动拉取、复选批量保存、上游元数据与 1M 上下文回退）、
 * 「测试连接」（逐个模型发最小对话请求，绿点/红点与汇总回执）、手动添加/编辑模型。
 * mock 服务器三态（两模型/空清单/500）驱动获取链路，chat 端点驱动模型测试；不依赖真实网络。
 * 官方目录接入路径见 provider-catalog.spec.ts。
 */
import { test, expect, type Page } from '@playwright/test'
import http from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import {
  closeElectronSession,
  e2eResultsRoot,
  launchElectronSession,
  type ElectronSession,
} from './helpers/electron-session'

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const PROVIDER_NAME = '自定义探针'
const PROVIDER_API_LABEL = 'OpenAI 对话补全（/chat/completions）'
const MODEL_IDS = ['alpha', 'beta']

let session: ElectronSession
let settings: Page | undefined
let mockServer: http.Server | null = null
let mockPort = 0
/** mock 三态：two 两模型 / empty 空清单 / error 500 / family 族目录形态（族目录 404、族根才有清单）/ colon 模型 ID 含冒号 */
let mockMode: 'two' | 'empty' | 'error' | 'family' | 'colon' = 'two'
/** 模型测试的 chat 回执：ok 全部成功 / one-fails beta 失败 / all-fail 全部失败 */
let chatMode: 'ok' | 'one-fails' | 'all-fail' = 'ok'

/** 网关（OpenCode 等）真实返回的模型 ID 形态：模型段内自带冒号，如 `xxx-v1.0:free` */
const COLON_MODEL_IDS = ['commandcode/recursive/flint-v1.0:free', 'commandcode/stealth/glyph-cluster:free']

/** 上游 /models 的两条模型：alpha 带完整元数据，beta 只有 id（验证 1M 回退） */
function modelEntries(): Array<Record<string, unknown>> {
  if (mockMode === 'colon') return COLON_MODEL_IDS.map(id => ({ id, object: 'model' }))
  return [
    {
      id: 'alpha',
      object: 'model',
      display_name: 'Alpha 模型',
      context_window: 262144,
      max_output_tokens: 8192,
      reasoning: true,
      reasoning_levels: ['low', 'high'],
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
    },
    { id: 'beta', object: 'model' },
  ]
}

function providerBaseUrl(): string {
  return `http://127.0.0.1:${mockPort}/v1`
}

/** 最小 OpenAI chat SSE（pi-ai openai-completions 适配器消费） */
function writeChatSuccess(res: http.ServerResponse, model: string): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const chunks = [
    { id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: null }] },
    { id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ]
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
      if (mockMode === 'error') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'mock 故障注入' } }))
        return
      }
      // 族目录形态：清单只挂在族根（…/v1/models），族目录下的清单端点不存在
      if (mockMode === 'family' && req.url?.includes('/openai/')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'mock: 族目录无清单端点' } }))
        return
      }
      const data = (mockMode === 'two' || mockMode === 'family' || mockMode === 'colon')
        ? modelEntries()
        : []
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data, object: 'list' }))
      return
    }
    if (req.method === 'POST' && /\/chat\/completions$/.test(req.url ?? '')) {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', part => { body += part })
      req.on('end', () => {
        let model = ''
        try { model = String((JSON.parse(body) as { model?: unknown }).model ?? '') } catch { /* 非法 JSON 按空模型走失败分支 */ }
        if (chatMode === 'all-fail' || (chatMode === 'one-fails' && model.includes('beta'))) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'mock: invalid api key' } }))
          return
        }
        writeChatSuccess(res, model)
      })
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
  })
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server))
  return promise
}

async function openSettings(): Promise<Page> {
  if (settings && !settings.isClosed()) return settings
  const opened = session.app.waitForEvent('window', { timeout: 15_000 }).catch((error: unknown) => {
    throw new Error(`设置窗口事件未触发: ${error instanceof Error ? error.message : String(error)}`)
  })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
  return settings
}

async function gotoProviderPanel(win: Page): Promise<void> {
  await win.locator('.settings-nav-item').filter({ hasText: /^供应商配置$/ }).click()
  await expect(win.locator('.settings-nav-item.active')).toHaveText('供应商配置')
}

function providerCard(win: Page) {
  return win.locator('.provider-card').filter({ hasText: PROVIDER_NAME })
}

function fetchDialog(win: Page) {
  return win.locator('.n-modal').filter({ hasText: '获取模型' })
}

/** hover 前后某 CSS 属性值（settings-ia 同口径：断言「hover 只改背景/不改边框」类契约，免 token 换算） */
async function hoverPropDiff(win: Page, locator: ReturnType<Page['locator']>, prop: 'borderTopColor' | 'backgroundColor') {
  // 前序操作的鼠标可能仍停在目标上：测 before 前归位并等过渡回原，保证 before/after 口径干净
  await win.mouse.move(0, 0)
  await win.waitForTimeout(350)
  const before = await locator.evaluate((el, p) => getComputedStyle(el)[p as keyof CSSStyleDeclaration] as string, prop)
  await locator.hover()
  await win.waitForTimeout(350) // 过渡时长余量（duration-fast 140ms）
  const after = await locator.evaluate((el, p) => getComputedStyle(el)[p as keyof CSSStyleDeclaration] as string, prop)
  await win.mouse.move(0, 0)
  return { before, after }
}

test.beforeAll(async () => {
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  session = await launchElectronSession('provider-manual')
})

test.afterAll(async () => {
  await closeElectronSession(session)
  await new Promise<void>(resolve => { if (mockServer) mockServer.close(() => resolve()); else resolve() })
})

test.describe('自定义接入、获取模型与模型测试', () => {
  test('PM-01: 接入方式切到自定义，手工填写端点与协议创建供应商', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    // 添加按钮在空态与列表态均在页内唯一
    await win.getByRole('button', { name: '添加供应商' }).click()
    const modal = win.locator('.n-modal').filter({ hasText: '添加供应商' })
    await expect(modal).toBeVisible({ timeout: 10_000 })

    // 常见供应商一键填写已整体退役：弹窗内不再有预设块；默认走官方目录（左栏清单 + 右栏空态），自定义为显式切换
    await expect(modal.locator('.provider-presets')).toHaveCount(0)
    await expect(modal.locator('.provider-source')).toBeVisible()
    await expect(modal.locator('.catalog-pane')).toBeVisible()
    await modal.locator('.provider-source .n-radio-button').filter({ hasText: '自定义接入' }).click()
    // 切自定义后目录清单收起，字段区按「名称 / 端点 / 线协议 / 凭据」单列铺开
    await expect(modal.locator('.catalog-pane')).toHaveCount(0)
    await expect(modal.getByPlaceholder('供应商名称')).toHaveValue('')
    // 语义定位（ProviderFormDialog.vue 的 placeholder）：不依赖输入框位置索引
    await modal.getByPlaceholder('供应商名称').fill(PROVIDER_NAME)
    await modal.getByPlaceholder('请输入 API Key').fill('sk-test')
    await modal.getByPlaceholder('https://api.example.com/v1').fill(providerBaseUrl())
    await modal.locator('.provider-form .n-base-selection').first().click()
    await win.locator('.n-base-select-option').filter({ hasText: PROVIDER_API_LABEL }).click()
    // 高级配置默认折叠：不展开时不占据表单视口
    await expect(modal.locator('.advanced-collapse .n-collapse-item__content textarea')).toHaveCount(0)
    await modal.screenshot({ path: join(e2eResultsRoot, 'provider-manual', '自定义接入.png') })
    await modal.getByRole('button', { name: '保存' }).click()
    await expect(modal).toBeHidden({ timeout: 15_000 })
    await expect(providerCard(win)).toBeVisible({ timeout: 15_000 })
    // 尚无模型：测试连接禁用（测试对象是模型，不是供应商端点）
    await expect(providerCard(win).getByRole('button', { name: '测试连接' })).toBeDisabled()
    await expect(providerCard(win).locator('.empty-models')).toContainText('获取模型')
    await expect(providerCard(win).getByRole('button', { name: '发现模型' })).toHaveCount(0)
  })

  test('PM-02: 获取模型自动拉取；上游元数据落盘，缺上下文回退 1M，勾选批量保存', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    mockMode = 'two'
    const card = providerCard(win)
    await card.getByRole('button', { name: '获取模型' }).click()
    const dialog = fetchDialog(win)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    // 打开即自动拉取：无需再点第二个按钮
    const alphaRow = dialog.locator('.fetch-item').filter({ hasText: 'alpha' })
    const betaRow = dialog.locator('.fetch-item').filter({ hasText: 'beta' })
    await expect(alphaRow).toContainText('Alpha 模型')
    await expect(alphaRow).toContainText('262K 上下文')
    await expect(alphaRow).toContainText('思考：低·高')
    await expect(betaRow).toContainText('1M 上下文（默认）')
    await dialog.getByRole('button', { name: '全选' }).click()
    await expect(dialog.getByRole('button', { name: '保存 2 个模型' })).toBeEnabled()
    await dialog.getByRole('button', { name: '保存 2 个模型' }).click()
    await expect(win.locator('.n-message').filter({ hasText: '已保存 2 个模型（0 个已存在跳过）' })).toBeVisible({ timeout: 30_000 })
    await expect(dialog).toBeHidden({ timeout: 30_000 })
    for (const id of MODEL_IDS) {
      await expect(card.locator('.model-tag').filter({ hasText: id })).toBeVisible({ timeout: 10_000 })
    }

    // 落盘：alpha 携带上游元数据；beta 只有 id → 上下文回退 1M，无思考档位
    const modelsPath = join(session.workspaceRoot, '.inkmind', 'models.json')
    const stored = JSON.parse(await readFile(modelsPath, 'utf-8')) as { providers: Array<{ name: string; models?: Array<Record<string, unknown>> }> }
    const storedModels = stored.providers.find(p => p.name === PROVIDER_NAME)?.models ?? []
    expect(storedModels.find(m => m.id === 'alpha')).toMatchObject({
      name: 'Alpha 模型',
      contextWindow: 262144,
      maxTokens: 8192,
      reasoningEfforts: { low: 'low', high: 'high' },
    })
    expect(storedModels.find(m => m.id === 'beta')).toMatchObject({ contextWindow: 1000000 })
    expect(storedModels.find(m => m.id === 'beta')).not.toHaveProperty('reasoningEfforts')

    // 二次获取：已添加模型置灰，保存按钮禁用并给出「已全部添加」
    await card.getByRole('button', { name: '获取模型' }).click()
    const dialog2 = fetchDialog(win)
    await expect(dialog2).toBeVisible({ timeout: 10_000 })
    await expect(dialog2.locator('.fetch-item.added')).toHaveCount(2)
    await expect(dialog2.getByText('该供应商的模型已全部添加。')).toBeVisible({ timeout: 20_000 })
    await expect(dialog2.getByRole('button', { name: /保存/ })).toBeDisabled()
    await dialog2.getByRole('button', { name: '取消' }).click()
    await expect(dialog2).toBeHidden({ timeout: 10_000 })
  })

  test('PM-03: 获取模型空清单：给出重试与手动添加入口', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    mockMode = 'empty'
    const card = providerCard(win)
    await card.getByRole('button', { name: '获取模型' }).click()
    const dialog = fetchDialog(win)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(dialog.getByText('未发现可用模型。可手动添加，或检查供应商端点与 API Key 后重试。')).toBeVisible({ timeout: 20_000 })
    await expect(dialog.getByRole('button', { name: '重新获取' })).toBeVisible()
    // 「手动添加」切到手动表单（保留既有模型列表不受影响）
    await dialog.getByRole('button', { name: '手动添加' }).click()
    const manual = win.locator('.n-modal').filter({ hasText: '添加模型' })
    await expect(manual).toBeVisible({ timeout: 10_000 })
    await expect(manual.getByPlaceholder('请输入模型 ID')).toHaveValue('')
    await manual.getByRole('button', { name: '取消' }).click()
    await expect(manual).toBeHidden({ timeout: 10_000 })
  })

  test('PM-04: 获取模型失败：弹窗内就地展示上游中文原因，可重试', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    mockMode = 'error'
    const card = providerCard(win)
    await card.getByRole('button', { name: '获取模型' }).click()
    const dialog = fetchDialog(win)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(dialog.getByText(/模型服务异常（HTTP 500）/)).toBeVisible({ timeout: 20_000 })
    await expect(dialog.getByRole('button', { name: '重新获取' })).toBeVisible()
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    // 失败后切回正常态，不把错误态带进下一次打开
    mockMode = 'two'
  })

  test('PM-05: 测试连接逐个测试已保存模型，通过的模型显示绿点', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    mockMode = 'two'
    chatMode = 'ok'
    const card = providerCard(win)
    await card.getByRole('button', { name: '测试连接' }).click()
    await expect(win.locator('.n-message').filter({ hasText: '模型测试完成：2 个全部通过' })).toBeVisible({ timeout: 90_000 })
    await expect(card.locator('.model-health-dot.passed')).toHaveCount(2)
    await expect(card.locator('.model-health-dot.failed')).toHaveCount(0)
  })

  test('PM-06: 只读供应商卡与图像供应商卡无 hover 反馈', async () => {
    const win = await openSettings()
    // 图像供应商卡：models.json 追加 imageProviders 段，面板挂载现读（无需重启，ai-walkthrough 同口径）
    const modelsPath = join(session.workspaceRoot, '.inkmind', 'models.json')
    const models = JSON.parse(await readFile(modelsPath, 'utf-8')) as Record<string, unknown>
    models.imageProviders = [{ id: 'e2e-hover-img', name: '悬停契约图像供应商', api: 'openai-images', baseUrl: 'https://img.example.com/v1', models: [] }]
    await writeFile(modelsPath, JSON.stringify(models, null, 2), 'utf-8')

    // 对话供应商卡：只读卡片（仅内部按钮可交互），hover 时背景与描边均不变
    // （此前主色描边在墨金配色下即黑色边框，报障点）
    await gotoProviderPanel(win)
    const card = providerCard(win)
    await expect(card).toBeVisible({ timeout: 15_000 })
    const border = await hoverPropDiff(win, card, 'borderTopColor')
    expect(border.after, 'hover 不应改变边框色（只读卡片不设悬停反馈）').toBe(border.before)
    const bg = await hoverPropDiff(win, card, 'backgroundColor')
    expect(bg.after, 'hover 不应改变背景色').toBe(bg.before)

    // 图像供应商卡与对话供应商卡同一设计 token 组：hover 契约逐项同款
    await win.locator('.settings-nav-item').filter({ hasText: /^图像生成$/ }).click()
    await expect(win.locator('.settings-nav-item.active')).toHaveText('图像生成')
    const imageCard = win.locator('.image-provider-card').filter({ hasText: '悬停契约图像供应商' })
    await expect(imageCard).toBeVisible({ timeout: 15_000 })
    const imageBorder = await hoverPropDiff(win, imageCard, 'borderTopColor')
    expect(imageBorder.after, 'hover 不应改变边框色').toBe(imageBorder.before)
    const imageBg = await hoverPropDiff(win, imageCard, 'backgroundColor')
    expect(imageBg.after, 'hover 不应改变背景色').toBe(imageBg.before)
  })

  test('PM-07: 单个模型失败：红点带原因，汇总回执区分通过/失败', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    mockMode = 'two'
    chatMode = 'one-fails'
    const card = providerCard(win)
    await card.getByRole('button', { name: '测试连接' }).click()
    await expect(win.locator('.n-message').filter({ hasText: /模型测试完成：1 个通过，1 个失败/ })).toBeVisible({ timeout: 90_000 })
    await expect(card.locator('.model-health-dot.passed')).toHaveCount(1)
    await expect(card.locator('.model-health-dot.failed')).toHaveCount(1)
    const failedTitle = await card.locator('.model-health-dot.failed').getAttribute('title')
    expect(failedTitle).toContain('测试失败')
    expect(failedTitle).toMatch(/401|invalid api key/i)
    chatMode = 'ok'
  })

  test('PM-08: 发现的模型 ID 含冒号时导入并批量保存成功', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    // 真机报障形态：网关 /models 返回 `commandcode/recursive/flint-v1.0:free`
    await win.getByRole('button', { name: '添加供应商' }).click()
    const createModal = win.locator('.n-modal').filter({ hasText: '添加供应商' })
    await expect(createModal).toBeVisible({ timeout: 10_000 })
    await createModal.locator('.provider-source .n-radio-button').filter({ hasText: '自定义接入' }).click()
    await createModal.getByPlaceholder('供应商名称').fill('冒号模型探针')
    await createModal.getByPlaceholder('请输入 API Key').fill('')
    await createModal.getByPlaceholder('https://api.example.com/v1').fill(providerBaseUrl())
    await createModal.locator('.provider-form .n-base-selection').first().click()
    await win.locator('.n-base-select-option').filter({ hasText: PROVIDER_API_LABEL }).click()
    await createModal.getByRole('button', { name: '保存' }).click()
    await expect(createModal).toBeHidden({ timeout: 15_000 })

    const card = win.locator('.provider-card').filter({ hasText: '冒号模型探针' })
    await expect(card).toBeVisible({ timeout: 20_000 })
    // 自定义供应商未填 Key：信息色「未填 API Key」，不再用警告色「未配置」误导本地免密服务
    await expect(card.locator('.n-tag').filter({ hasText: '未填 API Key' })).toBeVisible()

    mockMode = 'colon'
    await card.getByRole('button', { name: '获取模型' }).click()
    const dialog = fetchDialog(win)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await dialog.getByRole('button', { name: '全选' }).click()
    await dialog.getByRole('button', { name: '保存 2 个模型' }).click()
    // 不出现「0 个落盘」的中断回执，且两条带冒号的 ID 都进卡片
    await expect(win.locator('.n-message').filter({ hasText: '已保存 2 个模型（0 个已存在跳过）' })).toBeVisible({ timeout: 40_000 })
    await expect(dialog).toBeHidden({ timeout: 30_000 })
    for (const id of COLON_MODEL_IDS) {
      await expect(card.locator('.model-tag').filter({ hasText: id })).toBeVisible({ timeout: 10_000 })
    }
    // 落盘形态：models.json 存的是剥离 provider 前缀的模型段（内部冒号原样保留）
    const modelsPath = join(session.workspaceRoot, '.inkmind', 'models.json')
    const stored = JSON.parse(await readFile(modelsPath, 'utf-8')) as { providers: Array<{ name: string; models?: Array<{ id: string }> }> }
    const storedModels = stored.providers.find(p => p.name === '冒号模型探针')?.models?.map(m => m.id) ?? []
    expect(storedModels).toEqual(expect.arrayContaining([...COLON_MODEL_IDS]))
    mockMode = 'two'
  })

  test('PM-09: 网关按协议族分目录时，获取模型回退族根清单端点并成功', async () => {
    const win = await openSettings()
    await gotoProviderPanel(win)
    // 端点改成族目录形态（…/inference/go/openai/v1）：族目录下的清单端点不存在，
    // 清单只挂在族根（…/inference/go/v1/models）——获取模型链路必须回退，否则弹窗恒报错
    const card = providerCard(win)
    await card.getByRole('button', { name: '编辑', exact: true }).click()
    const modal = win.locator('.n-modal').filter({ hasText: '编辑供应商' })
    await expect(modal).toBeVisible({ timeout: 10_000 })
    await modal.getByPlaceholder('https://api.example.com/v1').fill(`http://127.0.0.1:${mockPort}/inference/go/openai/v1`)
    await modal.getByRole('button', { name: '保存' }).click()
    await expect(modal).toBeHidden({ timeout: 15_000 })

    mockMode = 'family'
    await card.getByRole('button', { name: '获取模型' }).click()
    const dialog = fetchDialog(win)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(dialog.locator('.fetch-item').filter({ hasText: 'alpha' })).toBeVisible({ timeout: 20_000 })
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
  })
})
