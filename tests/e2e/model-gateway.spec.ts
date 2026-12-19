/**
 * 通用单模型网关 E2E：真实 Electron UI 保存工作空间中的一个 OpenAI Completions 模型，
 * 测试进程再以外部软件身份访问本机网关；上游仅指向测试内的 fake HTTP 服务，不访问正式模型环境。
 *
 * 网关能力对所有用户开放，断言聚焦面板配置、鉴权代理与端口生命周期。
 * 供应商直接预置到临时工作空间的 models.json，不创建或改写 local/auth.json 等凭据文件。
 */
import { test, expect, type Page } from '@playwright/test'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, projectRoot, type ElectronSession } from './helpers/electron-session'
import { seedRealModelConfig } from './helpers/real-model'
import {
  isEnvironmentModelFailureText,
  probeRealModel,
  resolveRealModelTarget,
  type RealModelTarget,
} from '../helpers/model-preflight'
import type { ModelGatewaySettings, ModelGatewayState } from '../../src/shared/types/model-gateway'

test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)

const PROVIDER_ID = 'gateway-fake-provider'
const PROVIDER_NAME = '本机假上游'
const MODEL_ID = 'gateway-fake-model'
const MODEL_NAME = 'Fake Model'
const MODEL_OPTION_LABEL = `${PROVIDER_NAME} / ${MODEL_NAME}`
const FAKE_ANSWER = 'fake-openai-ok'

interface GatewayOption {
  providerId: string
  providerName: string
  modelId: string
  modelName: string
}

interface GatewaySnapshot {
  state: ModelGatewayState
  options: GatewayOption[]
}

interface UpstreamRequest {
  method: string
  path: string
  authorization: string | undefined
  apiKey: string | undefined
  marker: string | undefined
  body: Record<string, unknown>
}

interface FactoryConstants {
  modelGateway: { ui: Record<string, string> }
  settings: { ui: { nav: { items: Record<string, string> } } }
}

let session: ElectronSession | undefined
let settings: Page | undefined
let fakeServer: Server | undefined
let fakePort = 0
let gatewayPort = 0
let workspaceRoot = ''
let dshHome = ''
let uiCopy: Record<string, string> = {}
let navTitle = ''
let realTarget: RealModelTarget | null = null
let realModelReady = false
let realModelSkipReason = ''
const upstreamRequests: UpstreamRequest[] = []

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

async function readRequestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  if (chunks.length === 0) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('fake upstream expects a JSON object')
  return parsed as Record<string, unknown>
}

async function startFakeUpstream(): Promise<Server> {
  const server = createServer((request, response) => {
    void readRequestBody(request).then(body => {
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      upstreamRequests.push({
        method: request.method ?? '',
        path,
        authorization: request.headers.authorization,
        apiKey: request.headers['x-api-key'] as string | undefined,
        marker: request.headers['x-e2e-marker'] as string | undefined,
        body,
      })
      if (request.method === 'GET' && path === '/v1/models') {
        sendJson(response, 200, { object: 'list', data: [{ id: MODEL_ID, object: 'model', owned_by: 'fake' }] })
        return
      }
      if (request.method === 'POST' && path === '/v1/chat/completions') {
        sendJson(response, 200, {
          id: 'chatcmpl-inkmind-e2e',
          object: 'chat.completion',
          created: 1,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: FAKE_ANSWER }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
        return
      }
      sendJson(response, 404, { error: { message: `fake upstream: unsupported ${request.method} ${path}` } })
    }).catch(() => {
      if (!response.headersSent) sendJson(response, 400, { error: { message: 'fake upstream: invalid JSON' } })
      else response.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return server
}

async function stopFakeUpstream(): Promise<void> {
  if (!fakeServer) return
  const server = fakeServer
  fakeServer = undefined
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

async function pickFreePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      probe.off('error', reject)
      resolve()
    })
  })
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  return port
}

/** 直接绑定目标端口，用来证明关闭后监听器确实释放了端口，而不只是 /health 不再应答。 */
async function canBindPort(port: number): Promise<boolean> {
  const probe = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => {
        probe.off('error', reject)
        resolve()
      })
    })
    return true
  } catch {
    return false
  } finally {
    if (probe.listening) await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) })
  const text = await response.text()
  return { status: response.status, body: JSON.parse(text) as T }
}

async function gatewaySnapshot(page: Page): Promise<GatewaySnapshot> {
  return page.evaluate(async () => {
    const bridge = window as unknown as {
      inkmind: { settings: { modelGatewayGet(): Promise<GatewaySnapshot> } }
    }
    return bridge.inkmind.settings.modelGatewayGet()
  })
}

async function openModelGatewayPanel(): Promise<{ page: Page; panel: ReturnType<Page['locator']> }> {
  const currentSession = session
  if (!currentSession) throw new Error('Electron 会话尚未启动')
  const existing = currentSession.app.windows().find(page => page !== currentSession.page && page.url().includes('/settings'))
  if (existing) {
    settings = existing
  } else {
    const opened = currentSession.app.waitForEvent('window', { timeout: 30_000 })
    await currentSession.page.locator('[data-testid="settings-btn"]').first().click()
    settings = await opened
  }
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 30_000 })
  const nav = settings.getByTestId('settings-nav-model-gateway')
  await expect(nav).toHaveText(navTitle)
  await nav.click()
  await expect(nav).toHaveClass(/active/)
  const panel = settings.locator('.model-gateway-panel')
  await expect(panel).toBeVisible({ timeout: 30_000 })
  return { page: settings, panel }
}

async function selectModel(panel: ReturnType<Page['locator']>, page: Page, label: string): Promise<void> {
  const select = panel.locator('.n-base-selection').first()
  await expect(select).not.toHaveClass(/n-base-selection--disabled/)
  await select.click()
  const option = page.locator('.n-base-select-option').filter({ hasText: label }).first()
  await expect(option).toBeVisible({ timeout: 30_000 })
  await option.click()
  await expect(select).toContainText(label)
}

test.beforeAll(async () => {
  const constants = JSON.parse(await readFile(join(projectRoot, 'defaults', 'constants.json'), 'utf8')) as FactoryConstants
  uiCopy = constants.modelGateway.ui
  navTitle = constants.settings.ui.nav.items['model-gateway']
  expect(navTitle).toBe('模型网关')

  fakeServer = await startFakeUpstream()
  fakePort = (fakeServer.address() as AddressInfo).port
  gatewayPort = await pickFreePort()
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-gateway-ws-'))
  dshHome = await mkdtemp(join(tmpdir(), 'inkmind-gateway-dsh-'))
  await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
  await writeFile(join(workspaceRoot, '.inkmind', 'models.json'), JSON.stringify({
    providers: [{
      id: PROVIDER_ID,
      name: PROVIDER_NAME,
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${fakePort}/v1`,
      models: [{ id: MODEL_ID, label: MODEL_NAME }],
    }],
  }, null, 2), 'utf8')

  session = await launchElectronSession('model-gateway', { workspaceRoot }, {
    DSH_HOME: dshHome,
  })

  realTarget = await resolveRealModelTarget()
  if (realTarget) {
    const probe = await probeRealModel({ target: realTarget })
    if (!probe.ready) {
      realModelSkipReason = probe.reason
    } else {
      await seedRealModelConfig(session, realTarget)
      realModelReady = true
    }
  }
})

test.afterAll(async () => {
  try {
    await closeElectronSession(session)
  } finally {
    await stopFakeUpstream().catch(() => undefined)
    if (dshHome) await rm(dshHome, { recursive: true, force: true }).catch(() => undefined)
    if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})

test('可选已有模型，保存后提供受鉴权的本机 OpenAI 兼容网关，关闭即释放端口', async () => {
  const { page, panel } = await openModelGatewayPanel()
  const enabled = panel.locator('.n-switch').nth(0)
  const requireAuth = panel.locator('.n-switch').nth(1)
  const lan = panel.locator('.n-switch').nth(2)

  await expect(enabled).toHaveAttribute('aria-checked', 'false')
  await expect(requireAuth).toHaveAttribute('aria-checked', 'true')
  await expect(lan).toHaveAttribute('aria-checked', 'false')
  await selectModel(panel, page, MODEL_OPTION_LABEL)

  const portInput = panel.locator('.n-input-number input')
  await portInput.fill(String(gatewayPort))
  await portInput.press('Tab')
  await expect(portInput).toHaveValue(String(gatewayPort))
  await enabled.click()
  await expect(enabled).toHaveAttribute('aria-checked', 'true')
  await panel.getByRole('button', { name: uiCopy.save, exact: true }).click()

  const expectedSettings: ModelGatewaySettings = {
    enabled: true,
    providerId: PROVIDER_ID,
    modelId: MODEL_ID,
    requireAuth: true,
    lan: false,
    port: gatewayPort,
  }
  const endpoint = `http://127.0.0.1:${gatewayPort}/v1`
  await expect.poll(async () => (await gatewaySnapshot(page)).state, { timeout: 30_000 }).toMatchObject({
    settings: expectedSettings,
    online: true,
    endpoint,
    model: { id: MODEL_ID, name: MODEL_NAME },
  })
  await expect(panel.locator('.n-alert').first()).toContainText(uiCopy.running)
  await expect(panel.locator('.endpoint-row code')).toHaveText(endpoint)
  const keyInput = panel.locator('textarea').first()
  await expect(keyInput).toHaveValue(/^[a-f0-9]{64}$/)
  const apiKey = await keyInput.inputValue()
  expect(apiKey).toHaveLength(64)
  const screenshotDir = join(e2eResultsRoot, 'model-gateway')
  await mkdir(screenshotDir, { recursive: true })
  await page.screenshot({ path: join(screenshotDir, 'gateway-online.png') })

  const health = await requestJson<{ status: string; model: string }>(`http://127.0.0.1:${gatewayPort}/health`)
  expect(health).toEqual({ status: 200, body: { status: 'ok', model: MODEL_ID } })

  const authHeaders = { authorization: `Bearer ${apiKey}` }
  const models = await requestJson<{ object: string; data: Array<{ id: string; object: string; owned_by: string }> }>(
    `http://127.0.0.1:${gatewayPort}/v1/models`,
    { headers: authHeaders },
  )
  expect(models.status).toBe(200)
  expect(models.body.object).toBe('list')
  expect(models.body.data).toEqual([{ id: MODEL_ID, object: 'model', created: 0, owned_by: 'inkmind' }])

  const unauthorizedModels = await requestJson<{ error: { type: string } }>(`http://127.0.0.1:${gatewayPort}/v1/models`)
  expect(unauthorizedModels.status).toBe(401)
  expect(unauthorizedModels.body.error.type).toBe('authentication_error')
  const unauthorizedChat = await requestJson<{ error: { type: string } }>(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL_ID, messages: [{ role: 'user', content: '不应到达上游' }] }),
  })
  expect(unauthorizedChat.status).toBe(401)
  expect(unauthorizedChat.body.error.type).toBe('authentication_error')
  expect(upstreamRequests, '未鉴权请求必须在网关侧拒绝，不能透传到 fake 上游').toHaveLength(0)

  const chatBody = {
    // 故意传别的模型名：通用网关必须强制使用面板选择并保存的那一个模型。
    model: 'client-requested-model',
    messages: [{ role: 'user', content: '请返回 fake 上游标记' }],
    max_tokens: 16,
    stream: false,
  }
  const chat = await requestJson<{
    model: string
    choices: Array<{ index: number; message: { role: string; content: string }; finish_reason: string }>
  }>(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json', 'x-e2e-marker': 'forwarded' },
    body: JSON.stringify(chatBody),
  })
  expect(chat.status).toBe(200)
  expect(chat.body.model).toBe(MODEL_ID)
  expect(chat.body.choices).toEqual([{ index: 0, message: { role: 'assistant', content: FAKE_ANSWER }, finish_reason: 'stop' }])
  expect(upstreamRequests).toHaveLength(1)
  const upstream = upstreamRequests[0]
  expect(upstream).toMatchObject({
    method: 'POST',
    path: '/v1/chat/completions',
    marker: 'forwarded',
    body: { ...chatBody, model: MODEL_ID },
  })
  expect(upstream.authorization, '客户端网关令牌不得作为上游供应商凭据透传').toBeUndefined()
  expect(upstream.apiKey).toBeUndefined()

  await enabled.click()
  await expect(enabled).toHaveAttribute('aria-checked', 'false')
  await panel.getByRole('button', { name: uiCopy.save, exact: true }).click()
  await expect.poll(async () => (await gatewaySnapshot(page)).state.online, { timeout: 30_000 }).toBe(false)
  await expect(panel.locator('.endpoint-row code')).toHaveText('')
  await expect.poll(() => canBindPort(gatewayPort), { timeout: 15_000 }).toBe(true)
})

interface RealChatResponse {
  model: string
  choices: Array<{ message: { role: string; content: string } }>
  error?: { message?: string }
}

async function requestRealChat(endpoint: string, key: string): Promise<RealChatResponse> {
  const retryDelays = [2_000, 5_000, 10_000]
  let lastEnvironmentFailure = ''
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    const response = await fetch(`${endpoint}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'client-requested-model',
        messages: [{ role: 'user', content: '请只回复：GATEWAY_REAL_OK' }],
        max_tokens: 256,
        stream: false,
      }),
      signal: AbortSignal.timeout(90_000),
    })
    const text = await response.text()
    let body: RealChatResponse | null = null
    try {
      body = JSON.parse(text) as RealChatResponse
    } catch {
      body = null
    }
    const errorMessage = body?.error?.message ?? ''
    if (response.ok && !errorMessage && body) return body
    const failureText = `${response.status} ${errorMessage || text}`
    if (!isEnvironmentModelFailureText(failureText)) {
      throw new Error(`真实模型网关聊天失败：${failureText.slice(0, 500)}`)
    }
    lastEnvironmentFailure = failureText
    const delay = retryDelays[attempt]
    if (delay === undefined) break
    console.log(`[real-model] 网关聊天命中环境限制，${delay}ms 后重试：${failureText.slice(0, 160)}`)
    await new Promise(resolve => setTimeout(resolve, delay))
  }
  test.skip(true, `真实模型网关聊天全程被环境限制：${lastEnvironmentFailure.slice(0, 300)}`)
  throw new Error('真实模型网关聊天未执行')
}

test('provider 车道：真实免费模型经桌面网关完成一次聊天', async () => {
  if (!realTarget || !realModelReady) {
    test.skip(true, realModelSkipReason || '当前未注入 provider 真实模型车道')
    return
  }
  const supplier = realTarget.supplier as Record<string, unknown>
  const providerId = String(supplier.id)
  const providerName = String(supplier.name ?? providerId)
  const models = supplier.models as Array<{ id: string; label?: string; name?: string }>
  const modelName = models[0]?.label || models[0]?.name || realTarget.modelId
  const optionLabel = `${providerName} / ${modelName}`
  const { page, panel } = await openModelGatewayPanel()
  const enabled = panel.locator('.n-switch').nth(0)
  await selectModel(panel, page, optionLabel)

  const portInput = panel.locator('.n-input-number input')
  await portInput.fill(String(gatewayPort))
  await portInput.press('Tab')
  await expect(portInput).toHaveValue(String(gatewayPort))
  await enabled.click()
  await expect(enabled).toHaveAttribute('aria-checked', 'true')
  await panel.getByRole('button', { name: uiCopy.save, exact: true }).click()

  const endpoint = `http://127.0.0.1:${gatewayPort}/v1`
  try {
    await expect.poll(async () => (await gatewaySnapshot(page)).state, { timeout: 30_000 }).toMatchObject({
      settings: { enabled: true, providerId, modelId: realTarget.modelId, port: gatewayPort },
      online: true,
      endpoint,
      model: { id: realTarget.modelId, name: modelName },
    })
    const apiKey = await panel.locator('textarea').first().inputValue()
    expect(apiKey).toHaveLength(64)
    const screenshotDir = join(e2eResultsRoot, 'model-gateway')
    await mkdir(screenshotDir, { recursive: true })
    await page.screenshot({ path: join(screenshotDir, 'gateway-online-real.png') })

    const chat = await requestRealChat(endpoint, apiKey)
    expect(chat.model).toBe(realTarget.modelId)
    expect(chat.choices).toHaveLength(1)
    expect(chat.choices[0]?.message.role).toBe('assistant')
    expect(chat.choices[0]?.message.content.trim()).not.toBe('')
  } finally {
    if (await enabled.getAttribute('aria-checked') === 'true') {
      await enabled.click()
      await panel.getByRole('button', { name: uiCopy.save, exact: true }).click()
    }
    await expect.poll(async () => (await gatewaySnapshot(page)).state.online, { timeout: 30_000 }).toBe(false)
    await expect.poll(() => canBindPort(gatewayPort), { timeout: 15_000 }).toBe(true)
  }
})
