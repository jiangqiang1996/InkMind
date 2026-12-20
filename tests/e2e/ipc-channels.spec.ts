/**
 * 专项 E2E：跨进程基础通道补全（通知 / 渲染层日志落盘 / 材料层无预算裁剪）。
 *
 * 覆盖：
 *   N1 notification:show 合法负载返回 success，非法标题返回中文 reason（不抛 rejection）。
 *   N2 log:renderer-write 成功落盘到工作空间 logs/（scope renderer:<source>），非法负载软失败。
 *   N3 大体量总纲注入后对话正常收敛，界面不出现任何「上下文已精简」提示。
 *
 * 依赖：内联 mock LLM（临时端口，模式与 agent-suggestions.spec.ts 同口径）。
 */
import { test, expect, type Page } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { novelDir } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'
import { factoryToolBindingsWith } from './fixtures/factory-json'
import { writeAgentPresetsFixture } from './helpers/agent-presets'

test.setTimeout(180_000)
test.describe.configure({ mode: 'serial' })

let session: ElectronSession
let workspace: Page
let mockServer: http.Server | null = null
let mockPort = 0

const novelName = '基础通道测试'

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'test' }
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'mock 回复：通道正常。' }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
  })
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server))
  return promise
}

async function seedProviderConfig() {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [] }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, 'mock'), null, 2), 'utf-8')
  await writeAgentPresetsFixture(agentDir, { base: '测试基座提示词' })
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify(
    await factoryToolBindingsWith({ 'novel-general': ['read', 'write'] }),
    null, 2), 'utf-8')
}

async function openWorkspace() {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
  const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(card).toBeVisible()
  const opened = session.app.waitForEvent('window')
  await card.getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
}

test.beforeAll(async () => {
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  session = await launchElectronSession('ipc-channels')
  await seedProviderConfig()
  await openWorkspace()
})

test.afterAll(async () => {
  try {
    if (session) await closeElectronSession(session)
  } finally {
    if (mockServer) {
      const { promise, resolve } = Promise.withResolvers<void>()
      mockServer.close(() => resolve())
      await promise
    }
  }
})

test('N1: notification:show 合法负载成功送达，非法标题软失败并返回中文原因', async () => {
  const ok = await workspace.evaluate(async () =>
    window.inkmind.notifications.show({ title: 'E2E 通知验收', body: '正文内容' })) as { success: boolean; reason?: string }
  // 无通知守护进程的环境如实返回软失败（主进程 Notification.isSupported 判定先行，标题校验不可达）
  if (!ok.success) {
    expect(ok).toMatchObject({ reason: '系统不支持通知' })
    return
  }
  expect(ok).toMatchObject({ success: true })

  const empty = await workspace.evaluate(async () =>
    window.inkmind.notifications.show({ title: '   ' })) as { success: boolean; reason?: string }
  expect(empty).toMatchObject({ success: false, reason: '通知标题无效' })

  const oversize = await workspace.evaluate(async (filler: string) =>
    window.inkmind.notifications.show({ title: filler }), '标'.repeat(201)) as { success: boolean; reason?: string }
  expect(oversize).toMatchObject({ success: false, reason: '通知标题无效' })
})

test('N2: log:renderer-write 落盘工作空间 logs/，非法负载软失败', async () => {
  const marker = `e2e-log-${Date.now()}`
  const ok = await workspace.evaluate(async (m: string) =>
    window.inkmind.log.write('info', m, 'e2e-ipc-channels'), marker) as { success: boolean; reason?: string }
  expect(ok, JSON.stringify(ok)).toMatchObject({ success: true })

  // 串行写队列异步落盘：轮询当天日志文件直至出现条目（scope 前缀 renderer:）
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const logFile = join(session.workspaceRoot, 'logs', `inkmind-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`)
  await expect.poll(async () => {
    try { return await readFile(logFile, 'utf-8') } catch { return '' }
  }, { timeout: 15_000, intervals: [200] }).toContain(`[renderer:e2e-ipc-channels] ${marker}`)

  // 级别非法：主进程白名单拒绝，软失败不抛 rejection
  const badLevel = await workspace.evaluate(async () =>
    (window.inkmind.log.write as unknown as (l: string, m: string) => Promise<unknown>)('fatal', 'x')) as { success: boolean; reason?: string }
  expect(badLevel).toMatchObject({ success: false, reason: '日志级别无效' })
})

test('N3: 大体量总纲不触发任何上下文精简提示（材料层无预算截断）', async () => {
  // 材料层按路径推导全量注入，无 token 预算裁决：写入大体量总纲后对话正常收敛，界面无「上下文已精简」toast
  const oversizePath = join(novelDir(session, novelName), '总纲', '99-超长总纲.md')
  await writeFile(oversizePath, '超长上下文填充内容。'.repeat(20_000), 'utf-8')
  const sidebar = workspace.locator('.workspace-sidebar')
  await sidebar.getByTitle('刷新').click()

  const panel = workspace.locator('.workspace-panel.open')
  await panel.locator('.chat-textarea textarea').fill('请基于总纲给出建议')
  await panel.locator('.send-btn').click()
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 60_000 })
  await expect(workspace.locator('.n-message').filter({ hasText: '上下文已精简' })).toHaveCount(0)
  const last = workspace.locator('.chat-message').last()
  await expect(last.locator('.error-hint')).toHaveCount(0)
  await expect(last.locator('.message-bubble')).toContainText('mock 回复', { timeout: 10_000 })
})

test('N4: tool-bindings 返回逐代理绑定与求交后的可见工具，保存校验精确工具名', async () => {
  // 绑定表 = 逐代理勾选清单（通用代理与其余内置代理同表逐项维护，无注册表全集豁免旁路）；
  // allowedTools 是它与本次运行注册表求交后的实际可见工具。
  const rows = await workspace.evaluate(async () => window.inkmind.settings.toolBindingsGet())
  const registered: string[] = rows.tools.map((tool: { name: string }) => tool.name)
  expect(registered.length).toBeGreaterThan(0)
  expect(rows.agents.length).toBeGreaterThan(0)
  for (const agent of rows.agents) {
    expect(agent.factoryBindings.length).toBeGreaterThan(0)
    for (const tool of agent.allowedTools ?? []) {
      expect(agent.bindings).toContain(tool)
      expect(registered).toContain(tool)
    }
  }
  // 通用代理行在表内且含委派族（可逐项增删，授权能力不再有旁路）
  const general = rows.agents.find((agent: { agentId: string }) => agent.agentId === 'novel-general')
  expect(general).toBeDefined()
  expect(general!.factoryBindings).toContain('delegate_task')

  // 保存：精确工具名必须命中本次注册表，未注册名整行拒绝且不落盘
  // （按通用代理自身生效清单原样回写，避免改动共享绑定表影响后续用例）
  const accepted = await workspace.evaluate(async (bindings: string[]) => window.inkmind.settings.toolBindingsSave({
    rows: [{ agentId: 'novel-general', bindings }],
  }), general!.bindings)
  expect(accepted).toMatchObject({ success: true })
  const notRegistered = await workspace.evaluate(async () => window.inkmind.settings.toolBindingsSave({
    rows: [{ agentId: 'novel-writer', bindings: ['no_such_tool'] }],
  }).catch((err: Error) => err.message))
  expect(JSON.stringify(notRegistered)).toContain('no_such_tool')
})
