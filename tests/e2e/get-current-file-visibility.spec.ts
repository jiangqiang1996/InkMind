/**
 * 当前选中文件工具（get_current_file）的模型可见面 E2E —— 出厂绑定增量交付的回归闸门。
 *
 * 本组钉的是升级路径的完整链路：
 * 「出厂新增一个工具 → 只改出厂 tool-bindings.json → 既有工作空间里该工具对模型完全不可见」。
 *
 * 根因：工作空间 .inkmind/agents/tool-bindings.json 是种子复制的**出厂快照**，代理条目停在种子时点，
 * 没有升级新增的工具名 → 绑定表 × 注册表求交的结果里就没有它 → 会话装配可见性门控对模型隐藏。
 * 修复面在 workspace-seed.ts syncFactoryToolMatrixAdditions：按种子标记 seededTools 台账只补
 * 「出厂有、台账无、工作空间无」的新增项（用户显式移除的工具不复活），并整条交付升级新增的内置代理。
 *
 * 本组的关键手法：**故意种一份缺 get_current_file 的旧绑定表快照**（既有工作空间的真实形态），
 * 再断言该工具仍出现在 mock 模型收到的请求体 tools 清单里。增量交付一坏，用例立刻红。
 * 这正是纯单元测试盖不到的缺口——单元测只验合并函数，验不出「种下去的那份文件会不会被遮蔽」。
 *
 * 全程离线：回环 mock 对话供应商，模型只回一句文本不发 tool_calls（本题只验可见面）。
 */
import { test, expect, type Page } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { encryptApiKey } from './helpers/safe-storage-cipher'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'
import { writeAgentPresetsFixture } from './helpers/agent-presets'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let AGENT: FactoryAgentLabels
let session: ElectronSession
let workspace: Page
let mockServer: http.Server | null = null
let mockPort = 0

const novelName = '当前选中文件可见面验证'
const MOCK_KEY = 'sk-mock-current-file-e2e'
/** 本组要验的工具名（真源 defaults/agents/tool-bindings.json） */
const TARGET_TOOL = 'get_current_file'

/**
 * mock 侧收到的请求留痕（进程内数组，不落文件）。
 * 落文件会引入两个失败面：目录不存在时 appendFileSync 抛在 http handler 里 → 应答永不写出 →
 * 面板卡在「正在对话」，症状与「应用没连上 mock」完全同形，排障时极易误判。内存数组无此歧义。
 */
const requestMarks: string[] = []
/** 每次 chat/completions 请求的模型可见面（tools 清单），按到达顺序 */
const visibleToolSets: string[][] = []
/** 每次 chat/completions 请求里某个工具的 description 原文（触发条件就写在这里，模型只看得到它） */
const toolDescriptions = new Map<string, string>()

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    res.on('error', () => { /* 客户端断开 */ })
    req.setEncoding('utf8')
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('error', () => { /* 客户端断开 */ })
    req.on('end', () => {
      let parsed: { model?: string; tools?: Array<{ function?: { name?: string; description?: string } }> } = {}
      try { parsed = JSON.parse(body) } catch { /* 保持默认 */ }
      // 全量请求留痕：/models 与 /chat/completions 都记，便于排障时确认应用是否真的连上了 mock
      requestMarks.push(`${req.method} ${req.url}`)
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'test', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        // 请求体 tools 清单即模型可见面：可见性门控（绑定表 ∩ 已注册名）的唯一可观测出口
        const visibleTools = (parsed.tools ?? []).map(t => t.function?.name ?? '?')
        visibleToolSets.push(visibleTools)
        // 工具 description 是触发条件的唯一载体（与技能同款做法）：用户说「当前正文」时模型能否
        // 想到调本工具，全看这段文字有没有随请求发出去，故一并留痕
        for (const entry of parsed.tools ?? []) {
          const fn = entry.function
          if (fn?.name && typeof fn.description === 'string') toolDescriptions.set(fn.name, fn.description)
        }
        const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: parsed.model ?? 'test' }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const sse = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) =>
          res.write(`data: ${JSON.stringify({ ...base, ...extra, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        sse({ role: 'assistant', content: '' }, null)
        sse({ content: '已收到你的消息。' }, null)
        sse({}, 'stop', { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
    })
  })
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server))
  return promise
}

/**
 * 启动前种子。
 *
 * 关键动作：`agents/tool-bindings.json` 种的是**出厂绑定表删掉 get_current_file 的旧快照**，模拟既有工作空间
 * （种子复制发生在该工具出厂之前）。绑定表增量交付一坏，这份快照就会把工具遮蔽掉。
 * 种子标记只给 seededSkills 空数组（不给 seededTools 台账），让增量交付以工作空间现状为基线补齐。
 */
async function seedWorkspaceConfig(workspaceRoot: string, cipher: string): Promise<void> {
  const agentDir = join(workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({
    defaultModelId: 'mock:test',
    bindings: [{ agentId: 'novel-general', modelId: 'mock:test' }, { agentId: 'novel-writer', modelId: 'mock:test' }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify({ mock: cipher }, null, 2), 'utf-8')
  await writeAgentPresetsFixture(agentDir, { base: '当前选中文件可见面测试基座提示词' })
  await writeFile(join(agentDir, '.seed-marker.json'), JSON.stringify({ seededAt: new Date().toISOString(), seededSkills: [] }, null, 2), 'utf-8')

  // 既有工作空间的真实形态：出厂绑定表的旧快照，writer 条目里没有本工具
  const factory = JSON.parse(readFileSync(join(process.cwd(), 'defaults', 'agents', 'tool-bindings.json'), 'utf-8')) as {
    bindings: Record<string, string[]>
  }
  const factoryWriter = factory.bindings['novel-writer'] ?? []
  const staleWriter = factoryWriter.filter(name => name !== TARGET_TOOL)
  expect(staleWriter.length, `出厂绑定表应含 ${TARGET_TOOL}，否则本组不成立`).toBe(factoryWriter.length - 1)
  // 种子标记刻意不给 seededTools 台账：以工作空间现状为基线一次性补齐升级差额
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({
    bindings: { ...factory.bindings, 'novel-writer': staleWriter },
  }, null, 2), 'utf-8')
}

async function openWorkspace(): Promise<void> {
  const listPage = session.page
  await listPage.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
  const dialog = listPage.getByRole('dialog', { name: '创建新作品' })
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
  await dialog.getByRole('button', { name: '创建' }).click()
  const card = listPage.locator('.novel-card').filter({ hasText: novelName })
  await expect(card).toBeVisible()
  const opened = session.app.waitForEvent('window').catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows().at(-1)!
  if (workspace === listPage) throw new Error('工作台窗口未打开')
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 }, { exact: false })
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
}

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  mkdirSync(e2eResultsRoot, { recursive: true })
  test.setTimeout(300_000)
  // 密文按 userData profile 派生密钥：先建会话 userData 目录并用它加密，再把同一目录交给待测会话
  const configBase = await mkdtemp(join(tmpdir(), 'inkmind-userdata-cf-e2e-'))
  const cipher = await encryptApiKey(MOCK_KEY, join(configBase, '.inkmind'))
  test.skip(cipher === null, '系统加密存储不可用：无法生成 auth.json 可解密文，可见面 e2e 前置条件缺失')
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  const wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-cf-e2e-ws-'))
  await seedWorkspaceConfig(wsRoot, cipher!)
  session = await launchElectronSession('get-current-file-visibility', { workspaceRoot: wsRoot }, {}, { reuse: { configBase, workspaceRoot: wsRoot }, viewportExact: false })
  await expect(session.page.locator('.novel-list, .app-header').first()).toBeVisible({ timeout: 30_000 })
  await openWorkspace()
})

test.afterAll(async () => {
  // 主进程日志留痕（排障用）：teardown 删除临时工作空间前拷出 logs/
  try {
    const logDir = join(session.workspaceRoot, 'logs')
    for (const file of await readdir(logDir).catch(() => [] as string[])) {
      await writeFile(join(e2eResultsRoot, `main-${file}`), await readFile(join(logDir, file), 'utf-8')).catch(() => undefined)
    }
  } catch { /* 留痕失败不影响清理 */ }
  try {
    if (mockServer) await new Promise<void>(resolve => mockServer!.close(() => resolve()))
  } catch { /* 关服失败不影响结论 */ }
  if (session) await closeElectronSession(session)
})

test('绑定表增量交付：既有工作空间的旧绑定快照遮蔽不了出厂新增工具', async () => {
  const panel = workspace.locator('.workspace-panel.open')
  // 对照组必须在「非豁免代理」上取：通用代理走注册表全集豁免（可见面 = 全集），
  // 拿它做对照恒真。写作代理按绑定表逐项裁剪，才是可见面门控的观测点。
  await panel.locator('.agent-select').click()
  const writerOption = workspace.locator('.n-base-select-option').filter({ hasText: AGENT['novel-writer'] }).first()
  await expect(writerOption).toBeVisible({ timeout: 10_000 })
  await writerOption.click()
  await expect(panel.locator('.agent-select')).toContainText(AGENT['novel-writer'], { timeout: 10_000 })

  requestMarks.length = 0
  visibleToolSets.length = 0
  toolDescriptions.clear()
  await panel.locator('.chat-textarea textarea').fill('当前正文')
  await panel.locator('.send-btn').click()
  // 回合收束（模型可见面断言的前提：拿到 tools 清单后必须能把这一轮跑完）
  await expect(panel.getByText('已收到你的消息。').first()).toBeVisible({ timeout: 60_000 })

  // 诊断信息随失败带出：面板实况 + mock 侧收到的全部请求，省掉一轮「猜哪儿断了」
  const context = [
    `面板文本：${(await panel.innerText()).slice(0, 400).replace(/\n+/g, ' | ')}`,
    `mock 收到的请求：${requestMarks.join(' ; ') || '(空：应用未连上 mock)'}`,
  ].join('\n')
  expect(visibleToolSets.length, `本次应至少收到一轮带工具清单的模型请求。${context}`).toBeGreaterThan(0)
  const visibleTools = visibleToolSets.at(-1) ?? []
  expect(visibleTools, `请求体工具清单应含 ${TARGET_TOOL}。${context}`).toContain(TARGET_TOOL)
  // 对照：可见面确实被裁剪过（不是把注册表原样倒给模型），否则本组只是恒真断言。
  // 对照项选工作空间级工具 save_draft：不在写作代理的绑定清单内，
  // 出现在请求体即说明「绑定表 ∩ 已注册名」这道门控整体失效。
  expect(visibleTools, `可见面应是绑定表∩已注册名，未绑定的工作空间工具不该出现。${context}`).not.toContain('save_draft')
})

test('触发条件随请求发出去：用户说「当前正文」时模型看得到该先调本工具', () => {
  // 授予 ≠ 会用。工具可见只是让模型「能」调，模型「会不会」调取决于 description 里的触发条件。
  // 这里验的就是这段文字真的进了请求体——它与技能「触发条件写进 description」是同一套机制。
  const description = toolDescriptions.get(TARGET_TOOL)
  expect(description, `${TARGET_TOOL} 的 description 未随请求发出`).toBeTruthy()
  for (const phrase of ['当前内容', '当前正文', '当前大纲', '当前设定']) {
    expect(description!, `触发短语缺失：${phrase}`).toContain(phrase)
  }
  expect(description!).toContain('向用户确认具体文件或拒绝执行')
  expect(description!).toContain('不要自行挑选文件')
})
