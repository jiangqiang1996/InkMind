/**
 * 专项 E2E：批量生成章节（章纲右键入口 → BatchGenerateDialog → writing store 批量流 → 进度区/落盘）。
 *
 * 覆盖：
 *   B1 章纲目录右键菜单出现「批量生成章节…」，对话框列出目标（默认全勾选）、全选/单行切换、
 *      指令输入可用；右侧面板默认代理（通用）存在时不显示「需先在 AI 面板选择智能体」。
 *   B2 mock LLM 走 write 工具逐文件落盘：运行中进度区（.batch-progress 百分比/当前文件）正向渲染，
 *      终态进度「已完成（N/N）」且章纲目标文件真实写入生成内容。
 *   B3 慢速流式下「停止生成」中止运行：对话框回到空闲态、进度区收起、无崩溃且不再产出写入。
 *   B4 「取消」关闭对话框无副作用：指令随关闭清空、不发起任何批量请求。
 *
 * mock 依据消息形态决定回复：工具结果轮 → 纯文本收尾；指令含【慢速】→ 长文本慢速流式（供 B3 中止）；
 * 否则按「批量生成 N 个文件」清单与已完成工具轮次发出下一个 write 工具调用（SSE 分片同 pipeline-run-loop）。
 */
import { test, expect, type Page, type Locator } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'
import { writeAgentPresetsFixture } from './helpers/agent-presets'

test.setTimeout(180_000)
// 用例间共享同一工作台与章纲目标（B2 的落盘结果是 B3/B4 的「无副作用」基线）：serial 模式
test.describe.configure({ mode: 'serial' })

let session: ElectronSession
let workspace: Page
let mockServer: http.Server
// 端口 0 由系统分配，避免固定端口被占用/并行 worker 冲突时 listen 抛 EADDRINUSE
let mockPort = 0

const novelName = '批量生成小说'
// 章纲目标（新契约：createEntry 名字原样落盘，须自带 .md 扩展名）
const OUTLINE_CHAPTERS = ['第一章', '第二章']
const outlinePaths = OUTLINE_CHAPTERS.map(name => `章纲/${name}.md`)
/** B2 断言用的生成内容标记（mock write 工具写入正文含该前缀） */
const GENERATED_MARK = '批量生成的正文内容'
/** 每轮 mock 响应前的固定延时：保证进度区运行态有可断言的时间窗（本地 mock 秒回会瞬态掠过） */
const MOCK_ROUND_DELAY_MS = 2_000
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
/** 已完成（res.end）的 chat/completions 轮次：B2 收尾据此等待主进程任务真正跑完收尾（cleanupTask），
 *  否则下一用例点「开始生成」会撞上「当前已有对话任务运行中」互斥（渲染层 settled 帧早于主进程清理） */
let completedChatRounds = 0

interface MockReply { toolCall?: { name: string; args: Record<string, string> }; text?: string; slow?: boolean }

/** 依据请求消息全文决定回复形态（工具调用轮次 = 已回传的 tool 消息数） */
function decideReply(messagesText: string, toolResultCount: number): MockReply {
  // B3：指令含【慢速】标记 → 长文本慢速流式，不调用工具（无进度帧、运行态常驻，供中止断言）
  if (messagesText.includes('【慢速】')) return { text: '【慢速】'.padEnd(2700, '流'), slow: true }
  // 「批量生成 N 个文件：\n- 章纲/第一章.md：…」清单：历史回放会重复旧清单，取最后一个清单块
  let targets: string[] = []
  let block: string[] = []
  for (const line of messagesText.split('\n')) {
    if (line.startsWith('批量生成 ')) { block = []; continue }
    const m = /^- (章纲\/[^：\n]+\.md)(?:：|$)/.exec(line)
    if (m) block.push(m[1])
    else if (block.length > 0) { targets = block; block = [] }
  }
  if (block.length > 0) targets = block
  if (targets.length > 0 && toolResultCount < targets.length) {
    const path = targets[toolResultCount]
    return { toolCall: { name: 'write', args: { file_path: path, content: `${GENERATED_MARK}（${path}）。` } } }
  }
  return { text: '批量生成已完成，全部目标文件均已写入。' }
}

function sseChunk(base: Record<string, unknown>, delta: Record<string, unknown>, finishReason: string | null): string {
  return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
}

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    // 中止后客户端断连：响应流 error 静默吸收，避免未处理 'error' 事件击穿 mock 服务进程
    res.on('error', () => { /* 客户端已断开 */ })
    // 按 Buffer 累积、'end' 时一次性 UTF-8 解码：逐 chunk 字符串拼接会在多字节字符跨 chunk 时产生 U+FFFD
    const chunks: Buffer[] = []
    req.on('data', chunk => { chunks.push(chunk as Buffer) })
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf-8')
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'test', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        let parsed: { messages?: Array<{ role: string; content?: unknown }> } = {}
        try { parsed = JSON.parse(body) } catch { /* 默认文本回复 */ }
        const messages = parsed.messages ?? []
        const toolResultCount = messages.filter(m => m.role === 'tool').length
        // dsh 用户消息 content 为内容块数组（{type:'text',text}）：逐块提取并扫描全部消息
        const fullText = messages.map(m => {
          const c = m.content
          if (typeof c === 'string') return c
          if (Array.isArray(c)) return c.map((part: unknown) => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : '')).join('\n')
          return ''
        }).join('\n')
        const reply = decideReply(fullText, toolResultCount)
        // 每轮响应前固定延时：为「正在准备…/正在处理」运行态与逐文件进度帧留出确定性断言窗口
        // （本地 mock 秒回时中间态瞬逝；慢速轮自身流式 40 秒，无需再叠加）
        if (!reply.slow) await delay(MOCK_ROUND_DELAY_MS)
        const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'test' }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(sseChunk(base, { role: 'assistant', content: '' }, null))
        if (reply.toolCall) {
          const callId = `call_${Date.now()}`
          res.write(sseChunk(base, { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: reply.toolCall.name, arguments: '' } }] }, null))
          const argsJson = JSON.stringify(reply.toolCall.args)
          for (let i = 0; i < argsJson.length; i += 16) {
            res.write(sseChunk(base, { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(i, i + 16) } }] }, null))
          }
          res.write(sseChunk(base, {}, 'tool_calls'))
          res.write('data: [DONE]\n\n')
          res.end()
          completedChatRounds += 1
          return
        }
        const text = reply.text ?? ''
        try {
          for (let i = 0; i < text.length; i += 8) {
            if (reply.slow) await delay(120)
            res.write(sseChunk(base, { content: text.slice(i, i + 8) }, null))
          }
          res.write(sseChunk(base, {}, 'stop'))
          res.write('data: [DONE]\n\n')
          res.end()
          if (!reply.slow) completedChatRounds += 1
        } catch { /* 客户端中止后写入失败：静默收场 */ }
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
    })
  })
  // error 事件（如 EADDRINUSE）必须 reject，否则 Promise 永不结算、beforeAll 静默挂起
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server))
  return promise
}

/** mock 供应商配置写入工作空间（必须在打开小说工作台前：dsh 运行时按窗口惰性初始化）。
 *  批量走右侧面板默认代理（general）：能力层对 general 固定放行全部读写与工具，无需权限矩阵夹具；
 *  agent-presets.yml 只写基础条目（无人设片段，不影响断言）。 */
async function seedProviderConfig() {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [] }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, 'mock')), 'utf-8')
  await writeAgentPresetsFixture(agentDir, { base: '你是小说写作助手。' })
}

/** 系统通知桩：批量完成/失败会经 notify() 走 notification:show，本机若「系统不支持通知」
 *  渲染层会 console.error 使会话 teardown 判失败——统一替换为恒成功桩（B2 完成通知路径） */
async function stubNotifications() {
  await session.app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('notification:show')
    ipcMain.handle('notification:show', () => ({ success: true }))
  })
}

async function openWorkspace() {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  const opened = session.app.waitForEvent('window').catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows()[session.app.windows().length - 1]
  if (workspace === session.page) throw new Error('工作台窗口未打开：waitForEvent 未触发且回退窗口为主页')
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
}

/** 章纲目录建两个空章节文件（名字原样落盘，显式带 .md），刷新文件树并展开章纲目录 */
async function prepareOutlineChapters() {
  for (const name of OUTLINE_CHAPTERS) {
    await workspace.evaluate((fileName: string) =>
      window.inkmind.editor.createEntry({ parentPath: '章纲', name: fileName, type: 'file' }), `${name}.md`)
  }
  await workspace.locator('.workspace-sidebar').getByTitle('刷新').click()
  const outlineDir = workspace.locator('.file-tree-node[data-tree-path="章纲"]')
  await expect(outlineDir).toBeVisible({ timeout: 10_000 })
  // 目录默认折叠（readTree expanded=false）：展开后才能断言子节点可见
  if (!((await outlineDir.getAttribute('class')) ?? '').includes('is-expanded')) await outlineDir.click()
  for (const name of OUTLINE_CHAPTERS) {
    await expect(workspace.locator(`.file-tree-node[data-tree-path="章纲/${name}.md"]`)).toBeVisible({ timeout: 10_000 })
  }
}

/** 章纲目录节点右键 → 点击「批量生成章节…」打开对话框并返回定位器 */
async function openBatchDialog() {
  const outlineNode = workspace.locator('.file-tree-node[data-tree-path="章纲"]')
  await expect(outlineNode).toBeVisible({ timeout: 10_000 })
  await outlineNode.click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '批量生成章节…' }).click()
  const dialog = workspace.getByRole('dialog', { name: '批量生成章节' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  return dialog
}

/** 等待右侧面板默认代理加载完成（chat.loadAgents 异步）：以对话框「开始生成」按钮解禁为就绪信号 */
async function waitForDefaultAgent(dialog: Locator) {
  await expect(dialog.getByRole('button', { name: '开始生成' })).toBeEnabled({ timeout: 15_000 })
}


/** 打开批量对话框、填指令并点「开始生成」，等待进度区出现；
 *  撞上主进程任务互斥（上一任务清理尾巴的竞态，alert「当前已有对话任务运行中」）时重开对话框重试 */
async function startBatch(instruction: string): Promise<Locator> {
  let dialog = await openBatchDialog()
  await waitForDefaultAgent(dialog)
  for (let attempt = 0; attempt < 6; attempt++) {
    await dialog.locator('#batch-instruction-input').fill(instruction)
    await dialog.getByRole('button', { name: '开始生成' }).click()
    const progress = dialog.locator('.batch-progress')
    const alert = dialog.locator('.n-alert')
    const outcome = await Promise.race([
      progress.waitFor({ state: 'visible', timeout: 5_000 }).then(() => 'running' as const),
      alert.waitFor({ state: 'visible', timeout: 5_000 }).then(() => 'alert' as const),
    ]).catch(() => 'timeout' as const)
    if (outcome === 'running') return dialog
    if (outcome === 'alert') {
      const text = (await alert.textContent()) ?? ''
      if (!text.includes('已有对话任务')) throw new Error(`开始批量生成出现意外错误提示：${text}`)
      // 互斥尾巴：关闭对话框（batchError 随重开清理）后重试
      await dialog.getByRole('button', { name: '取消' }).click()
      await expect(dialog).toBeHidden({ timeout: 5_000 })
      dialog = await openBatchDialog()
      await waitForDefaultAgent(dialog)
      continue
    }
    throw new Error('点击「开始生成」后进度区与错误提示均未出现')
  }
  throw new Error('主进程对话任务互斥在多次重试后仍未释放')
}
test.beforeAll(async () => {
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  session = await launchElectronSession('batch-generate')
  await seedProviderConfig()
  await createNovelViaUI(session.page, novelName)
  await openWorkspace()
  await stubNotifications()
  await prepareOutlineChapters()
})

test.afterAll(async () => {
  try {
    if (session) await closeElectronSession(session)
  } finally {
    // 无论会话关闭成败都释放 mock 服务端口，避免泄漏占用殃及后续运行
    if (mockServer) await new Promise<void>(resolve => { mockServer.close(() => resolve()) })
  }
})

test.describe('批量生成章节', () => {
  test('B1: 章纲右键打开对话框——目标清单、全选/单行切换、指令输入与默认代理就绪', async () => {
    const dialog = await openBatchDialog()
    // 章纲下两个文件全部列为目标且默认勾选
    const items = dialog.locator('.batch-item')
    await expect(items).toHaveCount(OUTLINE_CHAPTERS.length)
    for (const name of OUTLINE_CHAPTERS) {
      const item = items.filter({ hasText: name })
      await expect(item.locator('.n-checkbox')).toHaveClass(/n-checkbox--checked/)
    }
    await expect(dialog.locator('.batch-toolbar .n-checkbox')).toContainText(`全选 (${OUTLINE_CHAPTERS.length}/${OUTLINE_CHAPTERS.length})`)

    // 全选切换：取消 → 全不勾 → 再勾 → 全勾
    const selectAll = dialog.locator('.batch-toolbar .n-checkbox')
    await selectAll.click()
    await expect(selectAll).toContainText(`全选 (0/${OUTLINE_CHAPTERS.length})`)
    await expect(dialog.locator('.batch-item .n-checkbox--checked')).toHaveCount(0)
    await selectAll.click()
    await expect(selectAll).toContainText(`全选 (${OUTLINE_CHAPTERS.length}/${OUTLINE_CHAPTERS.length})`)

    // 整行点击切换单个目标（与 checkbox 同语义）
    const firstItem = items.filter({ hasText: OUTLINE_CHAPTERS[0] })
    await firstItem.click()
    await expect(selectAll).toContainText(`全选 (${OUTLINE_CHAPTERS.length - 1}/${OUTLINE_CHAPTERS.length})`)
    await expect(firstItem.locator('.n-checkbox')).not.toHaveClass(/n-checkbox--checked/)
    await firstItem.click()
    await expect(selectAll).toContainText(`全选 (${OUTLINE_CHAPTERS.length}/${OUTLINE_CHAPTERS.length})`)

    // 指令输入可用
    const instruction = dialog.locator('#batch-instruction-input')
    await instruction.fill('严格依据章纲要点展开正文。')
    await expect(instruction).toHaveValue('严格依据章纲要点展开正文。')

    // 右侧面板默认代理（通用）已加载：不出现「需先在 AI 面板选择智能体」，开始按钮可用
    await expect(dialog.locator('.batch-no-agent')).toHaveCount(0)
    await waitForDefaultAgent(dialog)

    // 收尾：取消关闭（B4 验证关闭清空指令）
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
  })

  test('B2: 开始生成——进度区推进、终态「已完成」且目标文件落盘', async () => {
    const roundsBefore = completedChatRounds
    // 填入真实指令（随批量提示词下发；mock 按清单驱动 write，与指令正文无耦合）
    const dialog = await startBatch('严格依据章纲要点展开正文。')

    // 运行态：进度区出现（百分比初始 0%），按钮切到「生成中…」
    const progress = dialog.locator('.batch-progress')
    await expect(progress).toBeVisible({ timeout: 15_000 })
    await expect(dialog.getByRole('button', { name: '生成中…' })).toBeVisible()
    await expect(progress.getByRole('button', { name: '停止生成' })).toBeVisible()
    // 百分比走 progressbar 的 aria-valuenow（inside 指示器 0% 时文本不可见，属性是确定性信号）
    await expect(progress.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0')

    // 逐文件进度：mock 按清单顺序 write，中间帧为「正在处理：<当前文件>（1/2）」
    // （清单顺序 = 文件树自然序，不钉死具体章名，只钉计数与进行时文案）
    await expect(progress.locator('.batch-progress-text')).toContainText(`正在处理：章纲/`, { timeout: 20_000 })
    await expect(progress.locator('.batch-progress-text')).toContainText(`（1/${OUTLINE_CHAPTERS.length}）`, { timeout: 20_000 })
    await expect(progress.locator('.batch-progress-text')).toContainText(`已完成（${OUTLINE_CHAPTERS.length}/${OUTLINE_CHAPTERS.length}）`, { timeout: 60_000 })
    // 终态百分比 100%
    await expect(progress.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')

    // 终态：运行态解除，开始按钮恢复、停止按钮收起
    await expect(dialog.getByRole('button', { name: '开始生成' })).toBeEnabled({ timeout: 15_000 })
    await expect(progress.getByRole('button', { name: '停止生成' })).toBeHidden({ timeout: 15_000 })

    // 真实落盘：章纲目标文件写入 mock 生成内容
    for (const relPath of outlinePaths) {
      const absPath = join(novelDir(session, novelName), relPath)
      await expect.poll(async () => (await readFile(absPath, 'utf-8')).includes(GENERATED_MARK), { timeout: 15_000 }).toBe(true)
    }

    // 收尾门禁：等待 mock 的全部轮次（2 次 write + 1 次文本终轮）结束，主进程 cleanupTask 释放任务互斥，
    // 否则 B3 立即启动会撞「当前已有对话任务运行中」
    await expect.poll(() => completedChatRounds - roundsBefore, { timeout: 60_000 }).toBe(OUTLINE_CHAPTERS.length + 1)
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
  })

  test('B3: 停止生成——慢速流式中止后回到空闲态且无新增写入', async () => {
    // 指令含【慢速】标记：mock 转入长文本慢速流式（约 40 秒），期间无任何 write 落盘
    const dialog = await startBatch('【慢速】请缓慢展开正文。')

    // 运行态：进度区出现（慢速轮无工具落盘，文案停留「正在准备…」），停止按钮待 taskId 返回后解禁
    await expect(dialog.locator('.batch-progress')).toBeVisible({ timeout: 15_000 })
    const stopButton = dialog.locator('.batch-progress').getByRole('button', { name: '停止生成' })
    await expect(stopButton).toBeEnabled({ timeout: 15_000 })

    // 中止前快照：目标文件内容（B2 落盘结果）不得被慢速轮改写
    const before = await Promise.all(outlinePaths.map(async relPath =>
      readFile(join(novelDir(session, novelName), relPath), 'utf-8')))

    await stopButton.click()

    // 回到空闲态：运行按钮复位、进度区收起（中止后无进度帧、store 拒收补发 settled 帧）
    await expect(dialog.getByRole('button', { name: '开始生成' })).toBeEnabled({ timeout: 30_000 })
    await expect(dialog.locator('.batch-progress')).toBeHidden({ timeout: 15_000 })

    // 无副作用：文件内容与中止前一致，且无错误 alert
    for (let i = 0; i < outlinePaths.length; i++) {
      const current = await readFile(join(novelDir(session, novelName), outlinePaths[i]), 'utf-8')
      expect(current).toBe(before[i])
    }
    await expect(dialog.locator('.n-alert')).toHaveCount(0)

    // 会话未崩溃：工作台仍可交互（关闭对话框）
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
  })

  test('B4: 取消关闭对话框——指令清空、无进度区、目标文件保持不变', async () => {
    const dialog = await openBatchDialog()
    // 关闭再打开后指令已清空（watch visible=false 重置）
    await expect(dialog.locator('#batch-instruction-input')).toHaveValue('')
    // 上一次任务已结束：打开时残留进度/错误被清理
    await expect(dialog.locator('.batch-progress')).toHaveCount(0)
    await expect(dialog.locator('.n-alert')).toHaveCount(0)

    await dialog.locator('#batch-instruction-input').fill('不应触发的指令')
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })

    // 无副作用：不出现进度区，目标文件仍为 B2 落盘内容（未被改写）
    await expect(workspace.locator('.batch-progress')).toHaveCount(0)
    for (const relPath of outlinePaths) {
      const content = await readFile(join(novelDir(session, novelName), relPath), 'utf-8')
      expect(content).toContain(GENERATED_MARK)
      expect(content).not.toContain('不应触发的指令')
    }
  })
})
