/**
 * 字数一致性 E2E：编辑器状态栏显示的字数 === 模型通过 count_words 工具读到的字数。
 *
 * 这组钉的是本次口径统一的**用户可见结果**，也是纯单元测试盖不到的那一层：
 * 单测能证明 countWords 这个函数口径对、count_words 工具执行结果对，
 * 但证明不了「编辑器渲染的那个数」与「模型请求体里那个工具返回的数」是同一个来源。
 * 两端各绿一次、口径却分叉，正是这次要消灭的缺陷本身。
 *
 * 口径交叉对账用**手算常量**（见 EXPECTED_WORDS 的逐项拆解）而不是复述一份计数实现：
 * 复述会与产品实现一起漂移，改错两边时仍然恒绿；常量是人口可核的独立预言。
 *
 * 全程离线：回环 mock 对话供应商，模型只发一个 count_words 的 tool_call 再收口一句文本。
 */
import { test, expect, type Page } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'
import { expandChatProcess, waitForProcessRowVisible } from './helpers/chat-process'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const NOVEL = '字数一致性验证'
const CHAPTER_REL = '正文/0001-起风.txt'
const TARGET_TOOL = 'count_words'

/**
 * 章节全文（标题行 + 空行 + 一段正文），平台口径手算：
 *   标题「第1章 起风」  第/1/章/起/风            = 5 字（空格不计）
 *   正文                他/推/开/门/。          = 5 字（句号计入）
 *                       Hello / World          = 各 1 字（连续英文整词算 1）
 *                       ，                      = 1 字（标点计入）
 *                       2024                    = 1 字（连续数字整串算 1）
 *                       。                      = 1 字
 *   全角缩进与换行                              = 0 字
 *   合计                                          = 15 字
 * 若产品口径再变（标点不计 / 英文逐字母计 / 数字逐位计），本常量会当场对不上而红。
 */
const CHAPTER_TEXT = '第1章 起风\n\n　　他推开门。Hello World，2024。\n'
const EXPECTED_WORDS = 15

let session: ElectronSession
let page: Page
let mockServer: http.Server | null = null
let mockPort = 0

/** 每次 chat/completions 请求的模型可见面（tools 清单），按到达顺序 */
const visibleToolSets: string[][] = []
/** mock 是否已发出过 count_words 的 tool_call（证明工具真被调用而非恒定不发） */
let toolCallIssued = false

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    res.on('error', () => { /* 客户端断开 */ })
    req.setEncoding('utf8')
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('error', () => { /* 客户端断开 */ })
    req.on('end', () => {
      let parsed: { model?: string; messages?: Array<{ role?: string }>; tools?: Array<{ function?: { name?: string } }> } = {}
      try { parsed = JSON.parse(body) } catch { /* 保持默认 */ }
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'test', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        const messages = Array.isArray(parsed.messages) ? parsed.messages : []
        visibleToolSets.push((parsed.tools ?? []).map(t => t.function?.name ?? '?'))
        // 「开放工具调用」判定：最后一个带 tool_calls 的 assistant 之后已有 tool 结果且其后无 assistant
        let lastCallIdx = -1
        messages.forEach((m, i) => {
          if (m.role === 'assistant') lastCallIdx = i
        })
        const converged = lastCallIdx >= 0 && messages.slice(lastCallIdx + 1).some(m => m.role === 'tool')
        const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: parsed.model ?? 'test' }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const sse = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) =>
          res.write(`data: ${JSON.stringify({ ...base, ...extra, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        sse({ role: 'assistant', content: '' }, null)
        if (!converged) {
          toolCallIssued = true
          sse({ tool_calls: [{ index: 0, id: `call-${Date.now()}`, type: 'function', function: { name: TARGET_TOOL, arguments: JSON.stringify({ path: CHAPTER_REL }) } }] }, 'tool_calls')
        } else {
          sse({ content: '字数已核对。' }, null)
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

/** 状态栏字数（`EditorStatusBar` 的「字数统计」项，渲染 `{{ wordCount }} 字`） */
async function statusBarWords(ws: Page): Promise<number> {
  const text = await ws.locator('.editor-status-item[title="字数统计"]').innerText()
  const matched = /(\d[\d,]*)/.exec(text)
  if (!matched) throw new Error(`状态栏字数项未解析出数字：${JSON.stringify(text)}`)
  return Number(matched[1].replace(/,/g, ''))
}

test.beforeAll(async () => {

  mkdirSync(e2eResultsRoot, { recursive: true })
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  session = await launchElectronSession('count-words-consistency')
  await createNovelViaUI(session.page, NOVEL)
  const novelRoot = novelDir(session, NOVEL)
  await mkdir(join(novelRoot, '正文'), { recursive: true })
  await writeFile(join(novelRoot, CHAPTER_REL), CHAPTER_TEXT, 'utf-8')

  // 对话供应商指向 mock 服务器；写作代理绑定 mock 模型（工具绑定走工作空间出厂种子）
  const wsRoot = session.workspaceRoot
  await mkdir(join(wsRoot, '.inkmind', 'local'), { recursive: true })
  await writeFile(join(wsRoot, '.inkmind', 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  await writeFile(join(wsRoot, '.inkmind', 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, 'mock'), null, 2), 'utf-8')
  await writeFile(join(wsRoot, '.inkmind', 'model-bindings.json'), JSON.stringify({
    defaultModelId: 'mock:test', bindings: [{ agentId: 'novel-writer', modelId: 'mock:test' }],
  }, null, 2), 'utf-8')

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, page, { width: 2560, height: 1440 }, { exact: false })
  if (await page.locator('.workspace-panel.open').count() === 0) {
    await page.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(page.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
})

test.afterAll(async () => {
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

test('编辑器状态栏字数 = count_words 工具返回的字数 = 平台口径手算值', async () => {
  const sidebar = page.locator('.workspace-sidebar')
  await sidebar.locator('.section-btn').filter({ hasText: '正文' }).click()
  const node = sidebar.locator('.file-tree-name', { hasText: '0001-起风.txt' })
  await expect(node).toBeVisible({ timeout: 5_000 })
  await node.click()
  await expect(page.locator('.canvas-codemirror .cm-content[contenteditable="true"]')).toBeVisible({ timeout: 5_000 })

  // 编辑器侧：状态栏显示的字数（平台口径，含标题行）
  const editorWords = await statusBarWords(page)
  expect(editorWords, '状态栏字数应等于平台口径手算值').toBe(EXPECTED_WORDS)

  // 模型侧：让 mock 发一个 count_words 的 tool_call，工具行进入成功终态
  const panel = page.locator('.workspace-panel.open')
  visibleToolSets.length = 0
  toolCallIssued = false
  await panel.locator('.chat-textarea textarea').fill('这一章多少字？')
  await panel.locator('.send-btn').click()
  await expect(panel.getByText('字数已核对。').first()).toBeVisible({ timeout: 60_000 })

  expect(toolCallIssued, 'mock 未发出 count_words 的 tool_call，用例不成立').toBe(true)
  const visibleTools = visibleToolSets[0] ?? []
  expect(visibleTools, 'count_words 应出现在请求体工具清单里（绑定表 ∩ 已注册名）').toContain(TARGET_TOOL)

  const toolRow = panel.locator('.tool-row').filter({ hasText: '统计字数' }).first()
  await waitForProcessRowVisible(toolRow, panel, 60_000)
  await expect(toolRow).toHaveAttribute('data-state', 'ok', { timeout: 30_000 })
  // 整轮完成后过程组自动折叠：等回合收口控件出现并重新展开，再点击工具行披露行，
  // 避免在回复已可见但回合尚未收口的瞬间点击，随后被自动折叠隐藏
  await expect(panel.locator('.turn-process').last()).toBeVisible({ timeout: 30_000 })
  await expandChatProcess(panel)
  await expect(toolRow.locator('.disclosure-row')).toBeVisible({ timeout: 10_000 })
  await toolRow.locator('.disclosure-row').click()
  const out = toolRow.locator('.io-section.out .io-text').first()
  await expect(out).toBeVisible({ timeout: 10_000 })
  const outputText = await out.innerText()
  const matched = /"words"\s*:\s*(\d+)/.exec(outputText)
  expect(matched, `工具输出未解析出 words 字段：${JSON.stringify(outputText.slice(0, 300))}`).toBeTruthy()
  const toolWords = Number(matched![1])

  // 核心断言：两端同源。这是本次口径统一的用户可见结果，也是纯单测盖不到的一层。
  expect(toolWords, `模型侧字数应与编辑器一致（编辑器=${editorWords}，工具=${toolWords}）`).toBe(editorWords)
  expect(toolWords).toBe(EXPECTED_WORDS)
})
