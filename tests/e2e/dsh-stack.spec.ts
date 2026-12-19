/**
 * 官方 dsh 生态栈 E2E：覆盖本次改造的官方能力面（mock 模型驱动，无真实外部网络）。
 *
 * 覆盖：
 *   S1 settings.yaml 承载 MCP 配置：宿主文件通道写入即被 MCP supervisor 读出装载；mcp.json 不出现。
 *   S2 会话持久化：首轮对话后 sessions/ 出现 JSONL 产物；同会话键第二轮 resume 同一
 *      persistentId（编码目录数不变），且模型上下文延续（mock 按历史消息回 CONTEXT_OK）。
 *   S3 技能官方栈：绑定 kebab 技能后模型经官方 skill 工具加载正文（回复含技能标记）。
 *   S4 多层子代理：general 代理 subagent 工具剧本 → L1 卡片 + 完成摘要。
 *   S5 命令面：/goal 创建 → GoalStatusBar 展示 objective/轮次；/compact 转录消息上屏。
 *   S6 web 工具挂载：联网搜索开启（免密后端离线打到 mock 引擎实例）后 web_search
 *      对模型可见且调用成功收束。
 *   S7 MCP official-direct：stdio 服务器（server-everything 真实进程）工具直注
 *      mcp__<server>__<tool>，剧本调用回显收束。
 *   S8 全程无渲染进程报错。
 *
 * 剧本驱动：mock 服务按 user 文本标记返回 tool_calls（OpenAI SSE delta），工具结果
 * 回传后（messages 含 tool 角色）按标记返回收束文本。
 */
import { test, expect, type Page, type Locator } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import YAML from 'yaml'
import { launchElectronSession, closeElectronSession, e2eResultsRoot, setViewport, type ElectronSession } from './helpers/electron-session'
import { mockAuthMap } from './helpers/mock-credentials'
import { novelDir } from './helpers/workspace'
import { readFactoryJson, factoryToolBindingsWith } from './fixtures/factory-json'
import { writeAgentPresetsFixture } from './helpers/agent-presets'

test.setTimeout(300_000)

let session: ElectronSession
let workspace: Page
let mockServer: http.Server | null = null
let mockPort = 0

const novelName = '官方生态栈测试'

/** 工具结果回传后的收束回复（按首轮工具名）：OK/TOOL-ERROR 取自真实工具结果内容，
 *  使断言证明工具执行成功而非仅证明回合收束 */
const SETTLE_NEEDLES: Record<string, string> = {
  skill: 'ECHO-PROBE-BODY',
  // dsh 0.3 subagent 工具为异步激活：回执是 started subagent <name>，子代理结果经结算通知下一轮送达
  subagent: 'started subagent',
  web_search: '墨灵测试高亮',
  mcp__probe__echo: '墨灵MCP探针',
}
const SETTLE_PREFIX: Record<string, string> = {
  skill: '技能正文已加载',
  subagent: '子代理已委派',
  web_search: '联网搜索完成',
  mcp__probe__echo: 'MCP 回显确认',
}
/** 同工具多剧本时的按剧本判据（get_current_file：选中态要求可用；删除后要求不可用——
 *  若删除后仍返回 dataUsable=true，说明工具把已删文件当成了当前文件，用例以 TOOL-ERROR 暴露） */
const SCRIPT_SETTLE: Record<string, { needle: string; prefix: string }> = {
  '【剧本:gcf-选中】': { needle: '"dataUsable":true', prefix: '选中文件裁决' },
  '【剧本:gcf-已删】': { needle: '"dataUsable":false', prefix: '删除后裁决' },
}

/** 剧本内的单次工具调用形状 */
interface ScriptedCall { name: string; args: Record<string, unknown> }

/** 剧本：user 文本标记 → 模型应发起的工具调用（标记未命中时按收束文本回复） */
const SCRIPTS: Record<string, ScriptedCall> = {
  '【剧本:skill】': { name: 'skill', args: { name: 'echo-probe' } },
  '【剧本:subagent】': { name: 'subagent', args: { description: '子代理探针', prompt: '回复一句话：子代理收到。' } },
  '【剧本:web】': { name: 'web_search', args: { queries: ['墨灵 测试查询'] } },
  '【剧本:mcp】': { name: 'mcp__probe__echo', args: { message: '墨灵MCP探针' } },
  '【剧本:gcf-选中】': { name: 'get_current_file', args: {} },
  '【剧本:gcf-已删】': { name: 'get_current_file', args: {} },
}
/** 工具结果回传后的收束回复：OK/TOOL-ERROR 由真实工具结果内容是否含特征子串决定
 *  （剧本级判据优先于工具名级：同工具不同剧本的期望各不相同） */
function settleText(toolName: string, toolText: string, scriptKey?: string): string {
  const scripted = scriptKey ? SCRIPT_SETTLE[scriptKey] : undefined
  const prefix = scripted?.prefix ?? SETTLE_PREFIX[toolName] ?? '剧本收束'
  const needle = scripted?.needle ?? SETTLE_NEEDLES[toolName]
  const verdict = needle && toolText.includes(needle) ? 'OK' : 'TOOL-ERROR'
  // 失败时把工具结果头部带入回复：UI 快照即排障证据，免二次复跑
  const excerpt = verdict === 'OK' ? '' : `（工具结果：${toolText.slice(0, 120)}）`
  return `${prefix}：${verdict}。${excerpt}`
}

function scriptKeyOf(text: string): string | null {
  for (const key of Object.keys(SCRIPTS)) if (text.includes(key)) return key
  return null
}

/** 消息 content 归一为文本（线协议 content 可能是字符串或 [{type:'text',text}] 部件数组） */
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
      // 离线免密搜索后端：web-search-provider 的 searxng 引擎 GET <实例>/search?q=…&format=json，
      // 返回 { results: [{ url, title, content }] }（content 即模型可见摘要 snippet）
      if (req.method === 'GET' && /\/search\?/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({
          query: '墨灵 测试查询',
          results: [{ url: 'https://example.com/mock', title: 'Mock 结果', content: '墨灵测试高亮' }],
        }))
        return
      }
      let parsed: { messages?: Array<{ role: string; content?: unknown }>; model?: string } = {}
      try { parsed = JSON.parse(body) } catch { /* 保持默认 */ }
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'test', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        const messages = Array.isArray(parsed.messages) ? parsed.messages : []
        const userTexts = messages.filter(m => m.role === 'user').map(m => contentText(m.content))
        const toolNames = Array.isArray((parsed as { tools?: Array<{ function?: { name?: string } }> }).tools)
          ? ((parsed as { tools: Array<{ function?: { name?: string } }> }).tools).map(t => t.function?.name ?? '?')
          : []
        const calledCalls = messages
          .filter(m => m.role === 'assistant')
          .flatMap(m => ((m as { tool_calls?: Array<{ function?: { name?: string } }> }).tool_calls ?? []).map(c => c.function?.name ?? '?'))
        appendFileSync(join(e2eResultsRoot, 'mock-requests.log'),
          `${new Date().toISOString()} visibleTools=[${toolNames.join(',')}] called=[${calledCalls.join(',')}] users=${userTexts.map(t => JSON.stringify(t.slice(0, 60))).join('||')}\n`)
        // dsh 运行时会把 runtime-context 快照作为尾随 user 消息注入：剧本标记须扫描全部 user 消息。
        // bulk 是「无工具调用的剧本」（长文本构造可压缩历史），也必须参与标记选择——否则反向查找
        // 会越过它回落到历史里更早的剧本标记（如 subagent），整轮被错误重放（S5 曾如此假红）
        const lastUserText = userTexts[userTexts.length - 1] ?? ''
        const userText = [...userTexts].reverse().find(t => scriptKeyOf(t) !== null || t.includes('【剧本:bulk】')) ?? lastUserText
        // 每请求尾随新的 runtime-context user 消息且快照重嵌本轮人话：不能以 user 位置定轮界。
        // 用「开放工具调用」判定收敛轮：最后一个带 tool_calls 的 assistant 之后已有 tool 结果
        // 且其后无 assistant → 本请求为收敛轮；否则为剧本发起轮
        let lastCallIdx = -1
        messages.forEach((m, i) => {
          const tc = (m as { tool_calls?: unknown[] }).tool_calls
          if (m.role === 'assistant' && Array.isArray(tc) && tc.length > 0) lastCallIdx = i
        })
        const afterCalls = lastCallIdx >= 0 ? messages.slice(lastCallIdx + 1) : []
        const openCall = lastCallIdx >= 0 && afterCalls.some(m => m.role === 'tool') && !afterCalls.some(m => m.role === 'assistant')
        const turnTools = openCall ? afterCalls.filter(m => m.role === 'tool') : []
        // 上下文延续探针：历史含首轮自我介绍回复即证明 resume 带回了模型上下文
        const hasHistory = messages.some(m => m.role === 'assistant' && contentText(m.content).includes('自我介绍'))
        const key = scriptKeyOf(userText)
        // 子代理结算通知作为新一轮 user 消息注入（dsh 0.3 异步委派）：本轮只确认结算内容，不再重放历史剧本
        const completionNotice = lastUserText.includes('Background subagent ') && lastUserText.includes('finished')
        const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: parsed.model ?? 'test' }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const sse = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) =>
          res.write(`data: ${JSON.stringify({ ...base, ...extra, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        sse({ role: 'assistant', content: '' }, null)
        if (key && !openCall && !completionNotice) {
          const call = SCRIPTS[key]
          sse({ tool_calls: [{ index: 0, id: `call-${Date.now()}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, 'tool_calls')
        } else {
          const lastTool = turnTools[turnTools.length - 1] as { content?: unknown } | undefined
          const toolTexts = lastTool ? contentText(lastTool.content) : ''
          const calledName = lastCallIdx >= 0
            ? ((messages[lastCallIdx] as { tool_calls?: Array<{ function?: { name?: string } }> }).tool_calls?.[0]?.function?.name ?? '')
            : ''
          // 压缩请求（末条 user 是 compaction engine 指令）：必须回短摘要——回长文或回原文
          // 会被官方压缩判为「无法产出有用摘要」（Compaction could not produce a useful summary）
          const settle = lastUserText.includes('acting as a compaction engine')
            ? '会话历史压缩摘要（mock）：关键决定、进展与未决事项已归纳。'
            : completionNotice
              ? `子代理任务完成：${lastUserText.includes('自我介绍') ? 'OK' : 'TOOL-ERROR'}。`
              : key
                ? settleText(calledName || SCRIPTS[key].name, toolTexts, key)
                : userText.includes('【剧本:bulk】')
                  ? '批量载荷文本，用于构造可压缩历史。'.repeat(3000)
                  : hasHistory ? 'CONTEXT_OK：上下文延续确认。' : '这是墨灵 mock 模型的回复（含自我介绍）。'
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

/** server-everything 的 stdio 入口脚本绝对路径（真实 MCP 服务器进程） */
async function mcpServerScriptPath(): Promise<string> {
  const require = createRequire(import.meta.url)
  const pkg = require.resolve('@modelcontextprotocol/server-everything/package.json')
  const manifest = JSON.parse(await readFile(pkg, 'utf8')) as { bin?: Record<string, string> }
  const bin = Object.values(manifest.bin ?? {})[0]
  if (!bin) throw new Error('server-everything 缺少 bin 入口')
  return join(pkg, '..', bin)
}

/** 启动前种子：工作空间配置全量落盘（应用常量快照在启动期装载，覆盖层须先于启动存在） */
async function seedProviderConfig(workspaceRoot: string): Promise<void> {
  const agentDir = join(workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [{ agentId: 'general', modelId: 'mock:test' }] }, null, 2), 'utf-8')
  // 凭据不在此落盘：密文须由主进程 safeStorage 生成（helpers/mock-credentials），
  // 而本函数先于 Electron 启动执行——改由启动后 seedAuthCredentials() 补写（凭据按请求现读盘）
  await writeAgentPresetsFixture(agentDir, { base: '测试基座提示词' })
  // 工具绑定表是工具能力的唯一真源（general 不再走注册表全集豁免，缺失即零工具）：
  // 出厂绑定为基底，给 general 显式登记 MCP 整台通配——否则 collectSessionDeniedTools 会把
  // mcp__probe__* 全部隐藏，S7 的直注用例收到 EAGENT_PERM（当前会话已隐藏工具）
  const factoryBindings = await readFactoryJson<{ bindings: Record<string, string[]> }>('agents/tool-bindings.json')
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify(
    await factoryToolBindingsWith({ general: [...factoryBindings.bindings.general, 'mcp__probe__*'] }),
    null, 2), 'utf-8')
  // kebab 技能包：SKILL.md frontmatter（官方注册表候选校验口径）
  const skillDir = join(agentDir, 'skills', 'echo-probe')
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), [
    '---',
    'name: echo-probe',
    'description: E2E 探针技能：加载后回复必须包含 ECHO-PROBE-BODY 标记',
    '---',
    '',
    '技能正文：ECHO-PROBE-BODY。收到本技能指令的回复必须以该标记开头。',
    '',
  ].join('\n'), 'utf-8')
  await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: { general: ['echo-probe'] } }, null, 2), 'utf-8')
  // 本用例刻意预置工作空间级技能绑定；写入种子标记避免启动首种子把测试配置覆盖为出厂值
  await writeFile(join(agentDir, '.seed-marker.json'), JSON.stringify({
    seededAt: new Date().toISOString(),
    seededSkills: [],
  }, null, 2), 'utf-8')
  // 联网搜索（免密后端，离线：插件自有的 free-search 段把引擎实例指向回环 mock）+ MCP stdio 服务器
  // 一次落盘 settings.yaml；ELECTRON_RUN_AS_NODE 使 Electron 二进制以纯 Node 身份运行服务器脚本
  const script = await mcpServerScriptPath()
  await writeFile(join(agentDir, 'settings.yaml'), YAML.stringify({
    // 免密搜索后端自有的 free-search 段：宿主读出后并入插件 Config，引擎实例指向 mock，保证 e2e 不打真实公网
    'free-search': { provider: 'searxng', searxngInstances: [`http://127.0.0.1:${mockPort}`] },
    'inkmind-mcp': {
      servers: {
        probe: {
          transport: 'stdio',
          command: process.execPath,
          args: [script],
          env: { ELECTRON_RUN_AS_NODE: '1' },
        },
      },
    },
  }), 'utf-8')
}

/** 启动后补写凭据：safeStorage 密文只能在主进程生成，故与 seedProviderConfig 分两阶段 */
async function seedAuthCredentials(): Promise<void> {
  const authPath = join(session.workspaceRoot, '.inkmind', 'local', 'auth.json')
  await mkdir(dirname(authPath), { recursive: true })
  await writeFile(authPath, JSON.stringify(await mockAuthMap(session.app, 'mock'), null, 2), 'utf-8')
}

async function openWorkspace(): Promise<void> {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  if (!(await card.isVisible().catch(() => false))) {
    await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = session.page.getByRole('dialog', { name: '创建新作品' })
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
    await dialog.getByRole('button', { name: '创建' }).click()
    // 建书收敛（列表刷新 + 封面收编）在重载下会超过断言默认 10s：给 30s 预算（与文件内其它断言同档）
    await expect(card).toBeVisible({ timeout: 30_000 })
  }
  const opened = session.app.waitForEvent('window').catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows()[session.app.windows().length - 1]
  if (workspace === session.page) throw new Error('工作台窗口未打开')
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 }, { exact: false })
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
}

async function waitForTurnSettled(panel: Locator, timeoutMs = 180_000): Promise<void> {
  await expect(workspace.locator('.abort-btn')).toBeVisible({ timeout: 15_000 }).catch(() => undefined)
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: timeoutMs })
}

async function sendChat(text: string): Promise<void> {
  const panel = workspace.locator('.workspace-panel.open')
  await panel.locator('.chat-textarea textarea').fill(text)
  await panel.locator('.send-btn').click()
  await waitForTurnSettled(panel)
}

async function sendBuiltinCommand(text: string): Promise<void> {
  const panel = workspace.locator('.workspace-panel.open')
  await panel.locator('.chat-textarea textarea').fill(text)
  await panel.locator('.send-btn').click()
  await expect(workspace.locator('.chat-message.assistant').last()).toContainText(text.startsWith('/compact') ? 'Compact' : /Goal|No goal/, { timeout: 30_000 })
}

/** MCP 服务器工具经 stdio 握手异步注册：剧本调用前先以探针轮次等待工具进入模型可见清单，
 *  避免在注册完成前强制调用造成 unknown tool（真实模型只会调用可见工具） */
async function waitForToolVisible(needle: string, probes = 10): Promise<void> {
  const logPath = join(e2eResultsRoot, 'mock-requests.log')
  for (let i = 0; i < probes; i++) {
    const content = await readFile(logPath, 'utf8').catch(() => '')
    const last = content.trim().split(/\r?\n/).pop() ?? ''
    if (last.includes(needle)) return
    await sendChat('探针 ping：请只回复 pong。')
  }
  // 静默返回会把「工具始终不可见」放到剧本深处才以 unknown tool 暴露：此处显式收口
  throw new Error(`等待工具进入模型可见清单超时：${needle}（${probes} 轮探针内未出现）`)
}

function sessionsRoot(): string {
  return join(session.workspaceRoot, '.inkmind', 'sessions')
}

test.beforeAll(async () => {
  mkdirSync(e2eResultsRoot, { recursive: true })
  // 钩子超时独立于 test.setTimeout（模块级只作用于用例）：启动+建小说+开窗须宽限
  test.setTimeout(300_000)
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  // 启动前种子：应用常量快照在 main 引导最早期装载；
  // settings.yaml（websearch/MCP）必须先于进程启动落盘，出厂种子对已存在文件跳过
  const wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-dsh-stack-ws-'))
  await seedProviderConfig(wsRoot)
  session = await launchElectronSession('dsh-stack', { workspaceRoot: wsRoot }, {}, { viewportExact: false })
  await seedAuthCredentials()
  await openWorkspace()
  // 联网栈常驻挂载（无总开关），此处只等一次设置读取把 cordis 装配 tick 推完：
  // 读取 MCP 服务器配置会走 runtime-settings 通道并广播监听者，与剧本轮次之间不留装配竞态
  await workspace.evaluate(async () => {
    await window.inkmind.settings.globalGet()
  })
})
test.afterAll(async () => {
  try {
    // 主进程日志留痕（排障用）：teardown 删除临时工作空间前拷出 logs/
    const logDir = join(session.workspaceRoot, 'logs')
    const files = await readdir(logDir).catch(() => [] as string[])
    for (const f of files) {
      await writeFile(join(e2eResultsRoot, `main-${f}`), await readFile(join(logDir, f), 'utf8')).catch(() => undefined)
    }
  } catch { /* 留痕失败不影响清理 */ }
  try {
    if (session) await closeElectronSession(session)
  } finally {
    if (mockServer) await new Promise<void>(resolve => { mockServer?.close(() => resolve()) })
  }
})

test('S1 settings.yaml 承载 MCP 配置（mcp.json 不再出现）', async () => {
  const settingsPath = join(session.workspaceRoot, '.inkmind', 'settings.yaml')
  const doc = YAML.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>
  const mcpSection = doc['inkmind-mcp'] as { servers?: Record<string, unknown> } | undefined
  expect(mcpSection?.servers?.probe).toBeDefined()
  expect(existsSync(join(session.workspaceRoot, '.inkmind', 'mcp.json'))).toBe(false)
})

test('S2 会话持久化：产物落盘、resume 复用目录且上下文延续', async () => {
  await sendChat('你好，请用一句话自我介绍。')
  const last = workspace.locator('.chat-message').last()
  await expect(last.locator('.error-hint')).toHaveCount(0)
  const dirs = await readdir(sessionsRoot())
  expect(dirs.length).toBeGreaterThan(0)
  const projectDirs = await readdir(join(sessionsRoot(), dirs[0]))
  expect(projectDirs.length).toBeGreaterThan(0)
  const before = projectDirs.length
  await sendChat('继续：第二句话。')
  // resume 带回模型上下文：mock 见历史 assistant 消息即回 CONTEXT_OK
  const second = (await workspace.locator('.chat-message.assistant').last().locator('.message-content').allTextContents()).join('')
  expect(second).toContain('CONTEXT_OK')
  const projectDirsAfter = await readdir(join(sessionsRoot(), dirs[0]))
  expect(projectDirsAfter.length).toBe(before)
})

test('S3 技能官方栈：skill 工具调用与正文加载', async () => {
  await sendChat('【剧本:skill】请按技能指令回复。')
  const content = (await workspace.locator('.chat-message.assistant').last().locator('.message-content').allTextContents()).join('')
  expect(content).toContain('技能正文已加载：OK')
})

test('S4 多层子代理：L1 卡片与完成摘要', async () => {
  await sendChat('【剧本:subagent】请委派子代理完成。')
  const card = workspace.locator('.sub-agent-card').last()
  await expect(card).toBeVisible({ timeout: 30_000 })
  await expect(card.locator('strong')).toContainText('L1 子会话')
  // 首轮工具回执（dsh 0.3 异步激活）与子代理结算通知触发的下一轮完成摘要都要上屏
  const assistantTexts = () => workspace.locator('.chat-message.assistant .message-content').allTextContents()
  await expect.poll(async () => (await assistantTexts()).join('\n'), { timeout: 10_000 }).toContain('子代理已委派：OK')
  await expect.poll(async () => (await assistantTexts()).join('\n'), { timeout: 30_000 }).toContain('子代理任务完成：OK')
  // 子代理结算通知会再开一轮父会话：等该轮真正收尾再交棒 S5，
  // 否则 S5 的首条发送会因会话仍在运行而作为插话滞留，命令面用例整组脱靶
  await waitForTurnSettled(workspace.locator('.workspace-panel.open'))
})

test('S5 命令面：/goal 状态条与 /compact 转录', async () => {
  // /compact 需要越过保留窗口的可压缩历史：先注入一轮长回复再压缩
  await sendChat('【剧本:bulk】请输出长文本。')
  const panel = workspace.locator('.workspace-panel.open')
  // bulk 必须真实到达模型并收束（长回复是压缩面的前提）：先见其产出，再确认空闲。
  // 运行中发送会走插话车道滞留于无后继轮的轮尾，命令面用例将整组脱靶——命令只在空闲期受理
  await expect(workspace.locator('.chat-message.assistant').last()).toContainText('批量载荷文本', { timeout: 60_000 })
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 60_000 })
  await panel.locator('.chat-textarea textarea').fill('/goal 完成本套生态栈验收')
  await panel.locator('.send-btn').click()
  // 受理物证：命令成功即以转录消息插入消息流（失败则 toast 揭示原因——把 toast 带进报错便于定位）
  try {
    await expect(workspace.locator('.chat-message.user').last()).toContainText('/goal', { timeout: 30_000 })
  } catch (error) {
    const toasts = await workspace.locator('.n-message').allTextContents().catch(() => [] as string[])
    throw new Error(`/goal 命令未被受理；页面 toast=${JSON.stringify(toasts)}；原始错误：${String(error)}`)
  }
  const bar = workspace.locator('.goal-status')
  await expect(bar).toBeVisible({ timeout: 30_000 })
  await expect(bar).toContainText('完成本套生态栈验收')
  await expect(bar).toContainText('轮')
  // /goal 命令 IPC 返回时会清空输入框：等转录上屏（命令完成）再填 /compact，避免清框竞态。
  // 断言全部 assistant 消息而非 .last()：goal 续行轮的模型回复可能先于/晚于命令转录到达，
  // 只盯末条会在轮次回复插到后面时假红（mock 模型对本轮回复 CONTEXT_OK）
  await expect(workspace.locator('.chat-message.assistant').filter({ hasText: 'Goal' }).last()).toBeVisible({ timeout: 15_000 })
  // goal 续行轮会持续占用会话互斥（/compact 会被 beginCommand 拒为忙）。先经状态条暂停：
  // 该动作直连命令面、不受对话忙闸限制，主进程暂停时同时叫停在途轮；等轮次收口再压缩。
  const pauseBtn = bar.getByTestId('goal-pause-btn')
  if (await pauseBtn.count() > 0) await pauseBtn.click()
  await expect(bar.getByTestId('goal-resume-btn')).toBeVisible({ timeout: 30_000 })
  await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
  await panel.locator('.chat-textarea textarea').fill('/compact')
  await panel.locator('.send-btn').click()
  // 命令转录即时上屏（不经模型轮次）；失败时把 toast 文本带进报错便于定位（如压缩摘要不可用）
  try {
    await expect(workspace.locator('.chat-message.user').last()).toContainText('/compact', { timeout: 30_000 })
  } catch (error) {
    const toasts = await workspace.locator('.n-message').allTextContents().catch(() => [] as string[])
    throw new Error(`/compact 未被受理；toast=${JSON.stringify(toasts)}；原始错误：${String(error)}`)
  }
})

test('S6 web 工具挂载：web_search 对模型可见且免密搜索收束', async () => {
  await sendChat('【剧本:web】请查询最新信息。')
  const content = (await workspace.locator('.chat-message.assistant').last().locator('.message-content').allTextContents()).join('')
  expect(content).toContain('联网搜索完成：OK')
})

test('S7 MCP official-direct：mcp__ 工具直注并回显收束', async () => {
  await waitForToolVisible('mcp__probe__echo')
  const panel = workspace.locator('.workspace-panel.open')
  await panel.locator('.chat-textarea textarea').fill('【剧本:mcp】请调用探针服务器回显。')
  await panel.locator('.send-btn').click()
  // 外部 MCP 有副作用，自动审批模式仍要求用户确认；测试按“允许本次”结算审批卡。
  await expect(workspace.getByRole('button', { name: '允许本次' })).toBeVisible({ timeout: 30_000 })
  await workspace.getByRole('button', { name: '允许本次' }).click()
  await waitForTurnSettled(panel)
  const content = (await workspace.locator('.chat-message.assistant').last().locator('.message-content').allTextContents()).join('')
  expect(content).toContain('MCP 回显确认：OK')
})

test('S9 当前选中文件删除后：工具按实盘裁决，绝不把已删文件报成可用', async () => {
  // 新书目录树初始为空：落盘一个待选文件并经 fs watcher 推送上树
  const outlineDir = join(novelDir(session, novelName), '总纲')
  const outlinePath = join(outlineDir, '00-总纲.md')
  await mkdir(outlineDir, { recursive: true })
  await writeFile(outlinePath, '# 总纲\n\nS9 预置：待删除的选中文件。', 'utf-8')
  const sidebar = workspace.locator('.workspace-sidebar')
  const fileNode = sidebar.locator('.file-tree-name', { hasText: '00-总纲.md' }).first()
  // 目录树默认折叠：先等「总纲」目录节点上树，未展开时展开一次（已展开则文件节点直接可见）
  const dirNode = sidebar.locator('.file-tree-node.is-directory', { hasText: '总纲' }).first()
  await expect(dirNode).toBeVisible({ timeout: 20_000 })
  if (!(await fileNode.isVisible().catch(() => false))) await dirNode.click()
  await expect(fileNode).toBeVisible({ timeout: 20_000 })
  await fileNode.click()

  // ① 选中态：模型调 get_current_file → dataUsable=true（确立工具链真的有数据可取，用例才有判别力）
  await sendChat('【剧本:gcf-选中】请读取当前选中文件。')
  let content = (await workspace.locator('.chat-message.assistant').last().locator('.message-content').allTextContents()).join('')
  expect(content, `选中态应先给出可用裁决：${content.slice(0, 200)}`).toContain('选中文件裁决：OK')

  // ② 树内删除（右键菜单「删除」→ 确认对话框）：渲染层可能留陈旧选中，工具必须按磁盘实盘裁决
  await fileNode.click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible({ timeout: 10_000 })
  await menu.getByRole('menuitem', { name: '删除' }).click()
  const dialog = workspace.locator('.n-dialog')
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.getByRole('button', { name: '删除', exact: true }).click()
  await expect(fileNode).toHaveCount(0, { timeout: 10_000 })
  expect(existsSync(outlinePath), '删除应已落盘（磁盘上没有该文件）').toBe(false)

  // ③ 已删态：同一工具再调 → dataUsable=false（缺失或未选中皆可，但绝不能是可用的已删文件）
  await sendChat('【剧本:gcf-已删】请再次读取当前选中文件。')
  content = (await workspace.locator('.chat-message.assistant').last().locator('.message-content').allTextContents()).join('')
  expect(content, `删除后必须裁决为不可用：${content.slice(0, 200)}`).toContain('删除后裁决：OK')
})

test('S5b /goal 新会话隔离：新会话查询无目标，原会话仍在历史', async () => {
  const panel = workspace.locator('.workspace-panel.open')
  await panel.locator('.panel-btn[title="新建会话"]').click()
  const confirm = workspace.getByRole('dialog').filter({ hasText: '新建会话' })
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: '新建会话', exact: true }).click()
  await expect(workspace.locator('.goal-status')).toHaveCount(0)

  await sendBuiltinCommand('/goal')
  const emptyGoal = (await workspace.locator('.chat-message.assistant').last().locator('.message-content').allTextContents()).join('')
  expect(emptyGoal).toContain('No goal is currently set.')
  expect(emptyGoal).not.toContain('Status: paused')
  expect(emptyGoal).not.toContain('完成本套生态栈验收')

  await workspace.locator('[data-testid="chat-history-btn"]').click()
  const history = workspace.locator('[data-testid="chat-history-list"]')
  await expect(history.locator('.sh-item').first()).toBeVisible()
  await workspace.screenshot({ path: join(e2eResultsRoot, 'goal-session-scope.png') })
  await workspace.locator('[data-testid="chat-history-btn"]').click()
})

test('S8 全程无渲染进程报错', async () => {
  expect(session.consoleErrors).toEqual([])
})
