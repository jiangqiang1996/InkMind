/**
 * 运行中发送双通道 e2e（插话 / 排队）——本文件是该能力的唯一 UI 契约面：
 * 1. 默认插话（Enter）：用户气泡挂「待插入」徽标；送达即按生效点穿插——生效点之前的执行记录
 *    定格为完成段，插话气泡落到段间，模型据此的后续输出落入新开续段（assistant 气泡数 +1）。
 * 2. 排队（Ctrl+Enter）：消息不进消息流，聚合为输入区上方「N 条排队」汇总条；
 *    逐条「提升为插话 / 撤回」；「撤回」不产生任何气泡。
 * 3. 插话侧管理：徽标上「改为排队」（气泡移入排队区）与「撤回」（气泡消失）。
 * 4. 停止后插话自动续跑：中止运行中的任务后，无需任何用户操作，待送达插话即以后继任务执行并产出回复。
 * 5. 发送方式菜单：运行态分裂按钮的下拉给出「插话发送 / 排队发送」两项与键位提示。
 * 每步关键形态均落截图（tests/e2e/test-results/pending-*.png）作视觉取证。
 * 真实模型链路用本地 mock 供应商（【慢速】标记铺出可持续观察的流式窗口），其余链路全真。
 */
import { test, expect, type Locator } from '@playwright/test'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { mockAuthMap } from './helpers/mock-credentials'
import { mkdir, writeFile } from 'node:fs/promises'
import http from 'node:http'

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

let session: ElectronSession
let mockServer: http.Server
let mockPort = 0

/** 慢速首轮的分块参数：约 17 块 × 400ms ≈ 6.8s 流式窗口，足够在其间完成插话/排队与管理面取证 */
const SLOW_CHUNK = 16
const SLOW_DELAY_MS = 400
const SLOW_TEXT = '慢速流式首轮回复。'.repeat(30)
/** 慢速标记：本轮（尾部连续 user 帧）命中即走逐块延时，制造运行中窗口 */
const SLOW_MARK = '【慢速】'
/** mock 收到的每轮请求文本（尾部连续 user 帧拼接），供「后继任务以插话为输入」断言 */
const requests: string[] = []

function sseChunk(base: Record<string, unknown>, delta: Record<string, unknown>, finishReason: string | null): string {
  return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
}

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    // 中止（AbortController）会断开连接，此处吞掉写侧错误：未挂监听的 EPIPE/ECONNRESET
    // 会在测试进程内抛未捕获异常，把「中止后续跑」用例变成不可诊断的红
    res.on('error', () => undefined)
    req.on('data', chunk => { chunks.push(chunk as Buffer) })
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf-8')
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'test', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && /chat\/completions$/.test(req.url ?? '')) {
        let parsed: { messages?: Array<{ role: string; content?: unknown }> } = {}
        try { parsed = JSON.parse(body) } catch { /* 默认文本回复 */ }
        const contentOf = (c: unknown): string => {
          if (typeof c === 'string') return c
          if (Array.isArray(c)) return c.map(part => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : '')).join('\n')
          return ''
        }
        const messages = parsed.messages ?? []
        // 本轮用户输入 = 尾部连续 user 帧拼接（dsh 会在末尾追加 system-reminder 型 user 帧）
        let lastUserText = ''
        for (let i = messages.length - 1; i >= 0 && messages[i].role === 'user'; i--) {
          lastUserText = contentOf(messages[i].content) + '\n' + lastUserText
        }
        requests.push(lastUserText)
        const slow = lastUserText.includes(SLOW_MARK)
        // 回退用例的回执带上锚点标记：回退后按标记定位「那条回复」，不受对话里其它消息干扰
        const anchor = lastUserText.match(/回退锚点[甲乙丙丁]|回退后新消息/)?.[0]
        const text = slow ? SLOW_TEXT : anchor ? `回执：${anchor}` : '这是 mock 回复。'
        const base = { id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'test' }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(sseChunk(base, { role: 'assistant', content: '' }, null))
        void (async () => {
          for (let i = 0; i < text.length; i += SLOW_CHUNK) {
            if (slow) await new Promise(resolve => setTimeout(resolve, SLOW_DELAY_MS))
            if (res.destroyed) return
            res.write(sseChunk(base, { content: text.slice(i, i + SLOW_CHUNK) }, null))
          }
          if (res.destroyed) return
          res.write(sseChunk(base, {}, 'stop'))
          res.write('data: [DONE]\n\n')
          res.end()
        })()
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

/** mock 供应商配置写入工作空间（须在首个对话请求前：dsh 运行时按会话惰性构建 provider） */
async function seedProviderConfig(): Promise<void> {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [] }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, 'mock'), null, 2), 'utf-8')
}

test.beforeAll(async () => {
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as { port: number }).port
  session = await launchElectronSession('pending-dual-channel')
  await seedProviderConfig()
  await session.page.locator('.ga-fab').click()
  await expect(session.page.locator('.ga-panel')).toBeVisible({ timeout: 60_000 })
})

test.afterAll(async () => {
  try {
    await closeElectronSession(session)
  } finally {
    if (mockServer) await new Promise<void>(resolve => { mockServer.close(() => resolve()) })
  }
})

/** 取列表窗全局助手面板（未开则点开）；两个宿主的对话组件同源，本文件用列表窗做取证面 */
async function panel() {
  const locator = session.page.locator('.ga-panel')
  if (!(await locator.isVisible().catch(() => false))) {
    await session.page.locator('.ga-fab').click()
    await expect(locator).toBeVisible({ timeout: 30_000 })
  }
  return locator
}

/** 等待宿主完全空闲：运行态提示（`.delivery-hint`）只在有在途任务时渲染，
 *  它消失即驱动收尾完成；再顺带确认没有残留徽标/排队条目（上一轮遗留会被下一轮误当运行中发送） */
async function waitIdle(ga: Awaited<ReturnType<typeof panel>>): Promise<void> {
  await expect(ga.locator('.delivery-hint')).toHaveCount(0, { timeout: 120_000 })
  await expect(ga.locator('.pending-hint')).toHaveCount(0, { timeout: 30_000 })
  await expect(ga.locator('.pending-dock')).toHaveCount(0, { timeout: 30_000 })
}

/** 发一轮慢速对话并等流式窗口打开（占住运行态，供其间的运行中发送与管理面操作）。
 *  发送钮走 class 定位：运行态 aria-label 为「插话发送」，与菜单钮的「发送方式」按名匹配会撞成两命中 */
async function startSlowRound(text: string) {
  const ga = await panel()
  await waitIdle(ga)
  await ga.locator('textarea').fill(`${SLOW_MARK}${text}`)
  await ga.locator('.send-btn').click()
  await expect(ga.locator('.chat-message.assistant').last()).toContainText('慢速流式首轮回复', { timeout: 30_000 })
  return ga
}

/** 面板截图取证（落 e2e 证据根，文件名带序号便于逐帧比对） */
async function shot(ga: Awaited<ReturnType<typeof panel>>, name: string) {
  await ga.screenshot({ path: join(e2eResultsRoot, `pending-${name}.png`) })
}

test('默认插话：Enter 发送挂「待插入」徽标，输出并入当前轮不新起气泡', async () => {
  const ga = await startSlowRound('插话轮')
  const assistantBefore = await ga.locator('.chat-message.assistant').count()

  // 运行态形态：分裂发送钮（主钮=插话、菜单=发送方式）、中止钮并存、键位提示可见
  await expect(ga.locator('.send-btn')).toBeVisible()
  await expect(ga.locator('.send-btn')).toHaveAttribute('aria-label', '插话发送')
  await expect(ga.getByRole('button', { name: '中止生成' })).toBeVisible()
  await expect(ga.locator('.delivery-hint')).toContainText('Enter')
  await expect(ga.locator('.delivery-hint')).toContainText('Ctrl+Enter')

  // Enter = 插话（默认投递方式）：用户气泡入消息流并挂徽标，宿主轮状态不受影响
  await ga.locator('textarea').fill('插话纠偏')
  await ga.locator('textarea').press('Enter')
  const badge = ga.locator('.pending-hint')
  await expect(badge).toBeVisible({ timeout: 15_000 })
  await expect(badge).toContainText('待插入')
  await expect(ga.locator('.chat-message.user').last()).toContainText('插话纠偏')
  await shot(ga, '01-插话徽标')

  // 送达：徽标消失；插话按生效点穿插——生效点之前的输出留在完成段，插话气泡落到段间，
  // 模型据此的后续输出（mock 对含插话的新一轮请求）落入新开的续段（assistant 气泡 +1）
  await expect(badge).toHaveCount(0, { timeout: 90_000 })
  await expect(ga.locator('.chat-message.assistant')).toHaveCount(assistantBefore + 1, { timeout: 90_000 })
  // 插话气泡不得被甩到对话尾部：末条消息是承载后续输出的 assistant 续段
  await expect(ga.locator('.chat-message').last()).toHaveClass(/assistant/)
  await expect(ga.locator('.chat-message.assistant').last()).toContainText('这是 mock 回复。', { timeout: 30_000 })
  await shot(ga, '02-插话送达按生效点穿插')
})

test('排队：Ctrl+Enter 进汇总条，逐条提升为插话 / 撤回', async () => {
  const ga = await startSlowRound('排队轮')

  // Ctrl+Enter = 排队：消息不进消息流，只在输入区上方聚合成汇总条
  await ga.locator('textarea').fill('排队转插话')
  await ga.locator('textarea').press('Control+Enter')
  const dock = ga.locator('.pending-dock')
  await expect(dock).toBeVisible({ timeout: 15_000 })
  await expect(dock).toContainText('1')
  await expect(ga.locator('.chat-message.user').filter({ hasText: '排队转插话' })).toHaveCount(0)
  await shot(ga, '03-排队汇总条')

  // 点开汇总条：逐条列出排队内容，每条两枚管理动作（提升为插话 / 撤回）
  await dock.click()
  const item = session.page.locator('.pending-dock-item').filter({ hasText: '排队转插话' })
  await expect(item).toBeVisible({ timeout: 10_000 })
  await expect(item.getByRole('button', { name: '提升为插话' })).toBeVisible()
  await expect(item.getByRole('button', { name: '撤回' })).toBeVisible()
  await shot(ga, '04-排队清单与逐条管理')

  // 提升为插话：退出排队区、进入消息流并挂「待插入」徽标
  await item.getByRole('button', { name: '提升为插话' }).click()
  await expect(dock).toHaveCount(0, { timeout: 15_000 })
  await expect(ga.locator('.pending-hint')).toBeVisible({ timeout: 15_000 })
  await expect(ga.locator('.chat-message.user').last()).toContainText('排队转插话')
  await shot(ga, '05-排队提升为插话')

  // 撤回排队条目：不投递、不产生气泡
  await ga.locator('textarea').fill('排队撤回')
  await ga.locator('textarea').press('Control+Enter')
  await expect(dock).toBeVisible({ timeout: 15_000 })
  await dock.click()
  const cancelItem = session.page.locator('.pending-dock-item').filter({ hasText: '排队撤回' })
  await expect(cancelItem).toBeVisible({ timeout: 10_000 })
  await cancelItem.getByRole('button', { name: '撤回' }).click()
  await expect(dock).toHaveCount(0, { timeout: 15_000 })
  await expect(ga.locator('.chat-message.user').filter({ hasText: '排队撤回' })).toHaveCount(0)
  await expect(ga.locator('.chat-message').filter({ hasText: '排队撤回' })).toHaveCount(0)
})

test('插话管理：徽标上「改为排队」移入排队区、「撤回」移除气泡', async () => {
  const ga = await startSlowRound('插话管理轮')

  // 插话 → 改为排队：徽标消失、气泡移出消息流，进入排队汇总条
  await ga.locator('textarea').fill('插话转排队')
  await ga.locator('textarea').press('Enter')
  await expect(ga.locator('.pending-hint')).toBeVisible({ timeout: 15_000 })
  await ga.locator('.pending-hint').getByRole('button', { name: '改为排队' }).click()
  await expect(ga.locator('.pending-hint')).toHaveCount(0, { timeout: 15_000 })
  const dock = ga.locator('.pending-dock')
  await expect(dock).toBeVisible({ timeout: 15_000 })
  await expect(ga.locator('.chat-message.user').filter({ hasText: '插话转排队' })).toHaveCount(0)
  await shot(ga, '06-插话改为排队')

  // 排回去：排队区取回同一消息（重新挂徽标）
  await dock.click()
  const item = session.page.locator('.pending-dock-item').filter({ hasText: '插话转排队' })
  await expect(item).toBeVisible({ timeout: 10_000 })
  await item.getByRole('button', { name: '提升为插话' }).click()
  await expect(ga.locator('.pending-hint')).toBeVisible({ timeout: 15_000 })

  // 撤回插话：气泡一并消失，消息不投递
  await ga.locator('.pending-hint').getByRole('button', { name: '撤回' }).click()
  await expect(ga.locator('.pending-hint')).toHaveCount(0, { timeout: 15_000 })
  await expect(ga.locator('.chat-message').filter({ hasText: '插话转排队' })).toHaveCount(0)
  await expect(dock).toHaveCount(0)
})

test('停止后插话自动续跑：中止后无需操作，待送达插话以后继任务执行并产出回复', async () => {
  const ga = await startSlowRound('中止轮')
  const assistantBefore = await ga.locator('.chat-message.assistant').count()

  await ga.locator('textarea').fill('停止后续跑')
  await ga.locator('textarea').press('Enter')
  await expect(ga.locator('.pending-hint')).toBeVisible({ timeout: 15_000 })
  await shot(ga, '07-中止前的待送达插话')

  await ga.getByRole('button', { name: '中止生成' }).click()
  // 自动续跑：徽标被消费（后继任务以该插话为输入），新起一个 assistant 气泡承载回复
  await expect(ga.locator('.pending-hint')).toHaveCount(0, { timeout: 60_000 })
  await expect(ga.locator('.chat-message.assistant')).toHaveCount(assistantBefore + 1, { timeout: 60_000 })
  await expect(ga.locator('.chat-message.assistant').last()).toContainText('这是 mock 回复。', { timeout: 30_000 })
  // 主进程确实以该插话文本发起了后继请求（不是界面凭空多出的气泡）
  expect(requests.some(item => item.includes('停止后续跑'))).toBe(true)
  await shot(ga, '08-中止后插话自动续跑')
})

test('发送方式菜单：运行态分裂按钮列出插话/排队两项与键位', async () => {
  const ga = await startSlowRound('菜单轮')
  // 发送组在输入为空时整体禁用（含菜单钮），故先落一段未发送的文本
  await ga.locator('textarea').fill('待发送内容')
  await ga.getByRole('button', { name: '发送方式' }).click()
  const menu = session.page.locator('.n-dropdown-menu')
  await expect(menu).toBeVisible({ timeout: 10_000 })
  await expect(menu).toContainText('插话发送')
  await expect(menu).toContainText('排队发送')
  await expect(menu).toContainText('Enter')
  await expect(menu).toContainText('Ctrl+Enter')
  await shot(ga, '09-发送方式菜单')
  await session.page.keyboard.press('Escape')
  await expect(menu).toBeHidden({ timeout: 10_000 })
  await ga.locator('textarea').fill('')
})

// ── 回退 / 分支（fork atSeq）：全局助手宿主 ─────────────────────────────

/** 悬停某条消息并点它自己的操作入口（按钮在各气泡内部，按消息作用域定位）：
 *  rewind = 当前对话就地截断；branch = 在新对话中分支（原对话保留在历史里） */
async function messageAction(messageLocator: Locator, action: 'rewind' | 'branch'): Promise<void> {
  await messageLocator.hover()
  await messageLocator.locator(`[data-testid="${action === 'rewind' ? 'rewind-before-btn' : 'branch-btn'}"]`).click()
}

test('回退到此消息之前：目标及其后对话被截掉，提示词回填输入框，新消息从回退点继续', async () => {
  const ga = await panel()
  await waitIdle(ga)
  // 两轮对话（每轮一个独立任务；模型回执带锚点标记便于按条定位）
  await ga.locator('textarea').fill('回退锚点甲')
  await ga.locator('textarea').press('Enter')
  await expect(ga.locator('.chat-message.assistant').filter({ hasText: '回执：回退锚点甲' })).toBeVisible({ timeout: 60_000 })
  await waitIdle(ga)
  await ga.locator('textarea').fill('回退锚点乙')
  await ga.locator('textarea').press('Enter')
  await expect(ga.locator('.chat-message.assistant').filter({ hasText: '回执：回退锚点乙' })).toBeVisible({ timeout: 60_000 })
  await waitIdle(ga)
  const beforeCount = await ga.locator('.chat-message').count()

  // 第二条用户消息上「回退」（就地截断）：该消息与其后全部移除；提示词回填输入框（不自动发送）
  const second = ga.locator('.chat-message.user').filter({ hasText: '回退锚点乙' }).first()
  await messageAction(second, 'rewind')
  await expect(ga.locator('.chat-message').filter({ hasText: '回退锚点乙' })).toHaveCount(0, { timeout: 30_000 })
  await expect(ga.locator('.chat-message.user').filter({ hasText: '回退锚点甲' })).toHaveCount(1)
  expect(await ga.locator('.chat-message').count()).toBeLessThan(beforeCount)
  await expect(ga.locator('textarea')).toHaveValue('回退锚点乙', { timeout: 20_000 })
  await expect(session.page.locator('.n-message').filter({ hasText: '已回填' }).last()).toBeVisible({ timeout: 20_000 })
  // 回填只是草稿，可删可改：清空后输入新文本
  await ga.locator('textarea').fill('')

  // 从回退点继续：新消息照常得到回复（fork 后首条消息以种子历史建会话）
  await ga.locator('textarea').fill('回退后新消息')
  await ga.locator('textarea').press('Enter')
  await expect(ga.locator('.chat-message.assistant').filter({ hasText: '回执：回退后新消息' })).toBeVisible({ timeout: 60_000 })
  await waitIdle(ga)
  await shot(ga, '10-回退后继续')
})

test('在新对话中分支（用户消息）：新对话 = 前缀 + 输入框回填，原对话保留可切回', async () => {
  const ga = await panel()
  await waitIdle(ga)
  // 本文件串行共享同一 GA 会话：以前序留下的消息数为基线做相对断言（分支前缀 = 全部更早记录）
  const baseUsers = await ga.locator('.chat-message.user').count()
  await ga.locator('textarea').fill('回退锚点丙')
  await ga.locator('textarea').press('Enter')
  await expect(ga.locator('.chat-message.assistant').filter({ hasText: '回执：回退锚点丙' })).toBeVisible({ timeout: 60_000 })
  await waitIdle(ga)
  await ga.locator('textarea').fill('回退锚点丁')
  await ga.locator('textarea').press('Enter')
  await expect(ga.locator('.chat-message.assistant').filter({ hasText: '回执：回退锚点丁' })).toBeVisible({ timeout: 60_000 })
  await waitIdle(ga)

  // 对第二条用户消息分支：新对话 = 该消息之前的前缀（含丙一轮，不含丁）；原文回填新会话输入框并自动切换
  const second = ga.locator('.chat-message.user').filter({ hasText: '回退锚点丁' }).first()
  await messageAction(second, 'branch')
  await expect(session.page.locator('.n-message').filter({ hasText: '已在新对话里分支' }).last()).toBeVisible({ timeout: 20_000 })
  await expect(ga.locator('.chat-message.user')).toHaveCount(baseUsers + 1, { timeout: 30_000 })
  await expect(ga.locator('.chat-message.user').filter({ hasText: '回退锚点丙' })).toHaveCount(1)
  await expect(ga.locator('.chat-message').filter({ hasText: '回退锚点丁' })).toHaveCount(0)
  await expect(ga.locator('textarea')).toHaveValue('回退锚点丁', { timeout: 20_000 })
  await waitIdle(ga)

  // 原对话完整保留：历史里出现第二条会话（分支为「当前」），原对话可切回并含被分支掉的轮次
  await ga.locator('[data-testid="ga-history-btn"]').click()
  const history = ga.locator('[data-testid="ga-history-list"]')
  await expect(history.locator('.sh-item')).toHaveCount(2, { timeout: 30_000 })
  const originalRow = history.locator('.sh-item').filter({ hasNotText: '当前' })
  await expect(originalRow).toHaveCount(1)
  await originalRow.getByRole('button', { name: '切回' }).click()
  await expect(ga.locator('.chat-message.user')).toHaveCount(baseUsers + 2, { timeout: 30_000 })
  await expect(ga.locator('.chat-message.user').filter({ hasText: '回退锚点丁' })).toHaveCount(1)
  await waitIdle(ga)
  await shot(ga, '11-分支后原对话保留')
})