/**
 * 联网搜索 E2E（双入口 · 免密后端 · 全程离线）：
 * 列表窗「全局助手」与小说工作台「右侧 AI 助手」各自发起一轮 web_search，经第三方免密搜索
 * 后端取回来源并收束。剧本驱动（mock 模型按用户文本标记返回 tool_calls），引擎实例经插件自有的
 * `free-search` settings 段指向回环 mock，全程不打真实公网、结果确定。
 *
 * 覆盖：
 *   W1 全局助手（列表窗）：面板发起一轮 → 工具行「联网搜索」落 ok 态 → 收束回复带本入口专属来源。
 *   W2 工作台右侧助手：同链路另一入口、另一专属来源。
 *   W3 模型可见面：mock 收到的请求体 tools 清单含 web_search（工具可见性矩阵不误隐的回归防线）。
 *   W4 免密后端零凭据：工作空间只有对话供应商一枚凭据，搜索链路无任何搜索侧密钥。
 *   W5 全程无渲染进程报错。
 *
 * 收束文本的 OK/TOOL-ERROR 由 mock 裁决：取工具结果真实内容比对本入口来源域名，故断言证明的是
 * 「工具执行成功并带回来源」，不止「回合收束」。失败时把工具结果头部带进回复，UI 快照即排障证据。
 *
 * 凭据：auth.json 只落 safeStorage 密文，密文按 userData profile 派生密钥，故夹具先建 userData
 * 目录再经一次性 Electron 主进程加密，最后以 reuse 把同一目录交给待测会话（见 safe-storage-cipher）。
 */
import { test, expect, type Page } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { appendFileSync, mkdirSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import YAML from 'yaml'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { encryptApiKey } from './helpers/safe-storage-cipher'
import { writeAgentPresetsFixture } from './helpers/agent-presets'
import { waitForProcessRowVisible } from './helpers/chat-process'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let session: ElectronSession
let workspace: Page
let mockServer: http.Server | null = null
let mockPort = 0

const novelName = '联网搜索双入口验证'
/** mock 对话供应商凭据明文（仅用于生成同形态密文，磁盘上只落密文） */
const MOCK_KEY = 'sk-mock-web-search-e2e'
const GLOBAL_MARK = '【剧本:web-global】'
const WORKSPACE_MARK = '【剧本:web-workspace】'
/** 两入口各自的专属来源：引擎按查询词分派，收束文本按来源域名裁决 OK */
const SOURCE_GLOBAL = 'mock-global.inkmind.test'
const SOURCE_WORKSPACE = 'mock-workspace.inkmind.test'
const requestLogPath = join(e2eResultsRoot, 'web-search-assistants-requests.log')

interface WebScript { args: Record<string, unknown>; settlePrefix: string; needle: string }
const SCRIPTS: Record<string, WebScript> = {
  [GLOBAL_MARK]: { args: { queries: ['墨灵 全局助手联网探针'] }, settlePrefix: '全局助手联网', needle: SOURCE_GLOBAL },
  [WORKSPACE_MARK]: { args: { queries: ['墨灵 工作台联网探针'] }, settlePrefix: '工作台联网', needle: SOURCE_WORKSPACE },
}

function scriptKeyOf(text: string): string | null {
  return Object.keys(SCRIPTS).find(key => text.includes(key)) ?? null
}

/** 线协议 content 归一为文本（字符串或 [{type:'text',text}] 部件数组） */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .join('')
  }
  return ''
}

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    res.on('error', () => { /* 客户端断开 */ })
    req.setEncoding('utf8')
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('error', () => { /* 客户端断开 */ })
    req.on('end', () => {
      // 免密搜索后端的 searxng 引擎：GET <实例>/search?q=…&format=json → { results: [{url,title,content}] }
      // 按查询词分派来源：两入口各得专属来源，收束文本据此裁决，避免互相顶包
      if (req.method === 'GET' && /\/search\?/.test(req.url ?? '')) {
        const global = decodeURIComponent(req.url ?? '').includes('全局助手')
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({
          query: global ? '墨灵 全局助手联网探针' : '墨灵 工作台联网探针',
          results: [{
            url: `https://${global ? SOURCE_GLOBAL : SOURCE_WORKSPACE}/news`,
            title: '墨灵联网结果',
            content: global ? '墨灵全局来源高亮' : '墨灵工作台来源高亮',
          }],
        }))
        return
      }
      let parsed: { messages?: Array<{ role: string; content?: unknown }>; model?: string; tools?: Array<{ function?: { name?: string } }> } = {}
      try { parsed = JSON.parse(body) } catch { /* 保持默认 */ }
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'test', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        const messages = Array.isArray(parsed.messages) ? parsed.messages : []
        const userTexts = messages.filter(m => m.role === 'user').map(m => contentText(m.content))
        const visibleTools = (parsed.tools ?? []).map(t => t.function?.name ?? '?')
        const calledCalls = messages
          .filter(m => m.role === 'assistant')
          .flatMap(m => ((m as { tool_calls?: Array<{ function?: { name?: string } }> }).tool_calls ?? []).map(c => c.function?.name ?? '?'))
        appendFileSync(requestLogPath,
          `${new Date().toISOString()} visibleTools=[${visibleTools.join(',')}] called=[${calledCalls.join(',')}] users=${userTexts.map(t => JSON.stringify(t.slice(0, 60))).join('||')}\n`)
        // 运行时快照以尾随 user 消息注入：剧本标记扫描全部 user 消息（与 dsh-stack 同口径）
        const key = [...userTexts].reverse().map(scriptKeyOf).find(found => found !== null) ?? null
        // 轮界判定：最后一个带 tool_calls 的 assistant 之后已有 tool 结果且其后无 assistant → 收敛轮
        let lastCallIdx = -1
        messages.forEach((m, i) => {
          const calls = (m as { tool_calls?: unknown[] }).tool_calls
          if (m.role === 'assistant' && Array.isArray(calls) && calls.length > 0) lastCallIdx = i
        })
        const afterCalls = lastCallIdx >= 0 ? messages.slice(lastCallIdx + 1) : []
        const openCall = lastCallIdx >= 0 && afterCalls.some(m => m.role === 'tool') && !afterCalls.some(m => m.role === 'assistant')
        const lastTool = openCall ? afterCalls.filter(m => m.role === 'tool').at(-1) as { content?: unknown } | undefined : undefined
        const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: parsed.model ?? 'test' }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const sse = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) =>
          res.write(`data: ${JSON.stringify({ ...base, ...extra, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        sse({ role: 'assistant', content: '' }, null)
        if (key && !openCall) {
          // 发起轮：剧本调用 web_search（联网工具族的模型执行面入口）
          sse({ tool_calls: [{ index: 0, id: `call-${Date.now()}`, type: 'function', function: { name: 'web_search', arguments: JSON.stringify(SCRIPTS[key].args) } }] }, 'tool_calls')
        } else {
          const script = key ? SCRIPTS[key] : null
          const toolText = lastTool ? contentText(lastTool.content) : ''
          const settle = script
            ? (() => {
                const ok = toolText.includes(script.needle)
                return `${script.settlePrefix}：${ok ? 'OK' : 'TOOL-ERROR'}。${ok ? '' : `（工具结果：${toolText.slice(0, 160)}）`}`
              })()
            : '这是墨灵 mock 模型的回复。'
          sse({ content: settle }, null)
          sse({}, 'stop', { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
        }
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

/** 启动前种子：应用常量快照在 main 引导最早期装载，settings.yaml（联网开关 + 引擎实例）必须先于进程启动落盘 */
async function seedWorkspaceConfig(workspaceRoot: string, cipher: string): Promise<void> {
  const agentDir = join(workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  // 两入口各钉一个代理身份：列表窗全局助手（global）与工作台默认代理（general）
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({
    defaultModelId: 'mock:test',
    bindings: [{ agentId: 'global', modelId: 'mock:test' }, { agentId: 'novel-general', modelId: 'mock:test' }],
  }, null, 2), 'utf-8')
  // 唯一凭据 = 对话供应商（密文形态同 SafeStorageHelper.encrypt）：搜索后端零凭据，无搜索侧密钥
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify({ mock: cipher }, null, 2), 'utf-8')
  await writeAgentPresetsFixture(agentDir, { base: '联网搜索测试基座提示词' })
  // 种子标记：跳过出厂技能交付（联网链路与技能无关，避免整包拷贝拖慢启动）
  await writeFile(join(agentDir, '.seed-marker.json'), JSON.stringify({ seededAt: new Date().toISOString(), seededSkills: [] }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'settings.yaml'), YAML.stringify({
    // 免密搜索后端自有的 settings 段（插件注册面）：引擎实例指向回环 mock，保证 e2e 不打真实公网
    'free-search': { provider: 'searxng', searxngInstances: [`http://127.0.0.1:${mockPort}`] },
  }), 'utf-8')
}

/** 建书并打开工作台窗口，右侧 AI 助手面板展开 */
async function openWorkspace(): Promise<void> {
  const listPage = session.page
  const card = listPage.locator('.novel-card').filter({ hasText: novelName })
  if (!(await card.isVisible().catch(() => false))) {
    await listPage.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = listPage.getByRole('dialog', { name: '创建新作品' })
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
    await dialog.getByRole('button', { name: '创建' }).click()
    await expect(card).toBeVisible()
  }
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
  mkdirSync(e2eResultsRoot, { recursive: true })
  // 钩子超时独立于 test.setTimeout：mock 启动 + 密文生成 + 建书开窗须宽限
  test.setTimeout(300_000)
  // 密文按 userData profile 派生密钥：先建会话 userData 目录并用它加密，再把同一目录交给待测会话
  const configBase = await mkdtemp(join(tmpdir(), 'inkmind-userdata-web-e2e-'))
  const cipher = await encryptApiKey(MOCK_KEY, join(configBase, '.inkmind'))
  // 系统加密存储不可用 → auth.json 无法落可解密文，用例不具备前置条件：整组跳过并给中文原因
  test.skip(cipher === null, '系统加密存储不可用：无法生成 auth.json 可解密文，联网 e2e 前置条件缺失')
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  const wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-web-e2e-ws-'))
  await seedWorkspaceConfig(wsRoot, cipher!)
  session = await launchElectronSession('web-search-assistants', { workspaceRoot: wsRoot }, {}, { reuse: { configBase, workspaceRoot: wsRoot }, viewportExact: false })
  await expect(session.page.locator('.novel-list, .app-header').first()).toBeVisible({ timeout: 30_000 })
  await openWorkspace()
})

test.afterAll(async () => {
  try {
    // 主进程日志留痕（排障用）：teardown 删除临时工作空间前拷出 logs/
    const logDir = join(session.workspaceRoot, 'logs')
    for (const file of await readdir(logDir).catch(() => [] as string[])) {
      await writeFile(join(e2eResultsRoot, `main-${file}`), await readFile(join(logDir, file), 'utf8')).catch(() => undefined)
    }
  } catch { /* 留痕失败不影响清理 */ }
  try {
    if (session) await closeElectronSession(session)
  } finally {
    if (mockServer) await new Promise<void>(resolve => { mockServer?.close(() => resolve()) })
  }
})

test('W1 全局助手（列表窗）：web_search 工具行落 ok 态且收束带回本入口来源', async () => {
  const page = session.page
  await page.locator('.ga-fab').click()
  const panel = page.locator('.ga-panel')
  await expect(panel).toBeVisible()
  await panel.locator('.chat-textarea textarea').fill(`${GLOBAL_MARK}请联网检索今日要闻。`)
  await panel.getByRole('button', { name: '发送' }).click()
  const answer = panel.locator('.chat-message.assistant').last()
  await expect(answer).toContainText('全局助手联网：OK', { timeout: 120_000 })
  // 工具卡：标题取 toolLabels（web_search → 联网搜索），成功态 data-state=ok
  // Harness 标准模式：整轮完成后过程折叠、组正文收起；收束文本先于流式收口出现，
  // 轮询展开整轮过程与过程组直到工具行可见（一次性展开会撞上「展开后又被收口隐藏」的竞态）
  const toolRow = panel.locator('.tool-row').filter({ hasText: '联网搜索' }).last()
  await waitForProcessRowVisible(toolRow, panel, 30_000)
  await expect(toolRow).toHaveAttribute('data-state', 'ok')
  await page.screenshot({ path: join(e2eResultsRoot, 'web-search-global-assistant.png') })
})

test('W2 工作台右侧助手：web_search 工具行落 ok 态且收束带回本入口来源', async () => {
  const panel = workspace.locator('.workspace-panel.open')
  await panel.locator('.chat-textarea textarea').fill(`${WORKSPACE_MARK}请联网检索今日要闻。`)
  await panel.locator('.send-btn').click()
  const answer = workspace.locator('.chat-message.assistant').last()
  await expect(answer).toContainText('工作台联网：OK', { timeout: 120_000 })
  const toolRow = panel.locator('.tool-row').filter({ hasText: '联网搜索' }).last()
  await waitForProcessRowVisible(toolRow, panel, 30_000)
  await expect(toolRow).toHaveAttribute('data-state', 'ok')
  await workspace.screenshot({ path: join(e2eResultsRoot, 'web-search-workspace-assistant.png') })
})

test('W3 模型可见面：两入口请求体的工具清单都含 web_search', async () => {
  const lines = (await readFile(requestLogPath, 'utf8')).trim().split(/\r?\n/)
  for (const mark of [GLOBAL_MARK, WORKSPACE_MARK]) {
    const line = lines.find(entry => entry.includes(mark))
    expect(line, `未捕获带 ${mark} 的模型请求`).toBeDefined()
    // 请求体 tools 清单即模型可见面：web_search 缺席说明可见性门控误隐（提示词宣传、工具隐藏错配）
    expect(line!.match(/visibleTools=\[([^\]]*)\]/)?.[1] ?? '').toContain('web_search')
  }
})

test('W4 免密后端零凭据：工作空间只有对话供应商一枚凭据，搜索链路无搜索侧密钥', async () => {
  const auth = JSON.parse(await readFile(join(session.workspaceRoot, '.inkmind', 'local', 'auth.json'), 'utf8')) as Record<string, string>
  expect(Object.keys(auth)).toEqual(['mock'])
  expect(auth.mock).not.toContain(':')
  // 搜索后端实例只经插件 settings 段进入，该段无任何密钥字段（免密引擎的形态）
  const settings = YAML.parse(await readFile(join(session.workspaceRoot, '.inkmind', 'settings.yaml'), 'utf8')) as Record<string, Record<string, unknown>>
  // 联网栈常驻挂载：不再有联网总开关段，可见性一律由工具绑定表逐代理裁决
  expect(settings['inkmind-websearch']).toBeUndefined()
  expect(Object.keys(settings['free-search']).sort()).toEqual(['provider', 'searxngInstances'])
})

test('W5 全程无渲染进程报错', async () => {
  expect(session.consoleErrors).toEqual([])
})
