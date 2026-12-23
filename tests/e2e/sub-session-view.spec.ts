/**
 * 真实 Electron + 真实模型 E2E：子代理会话视图（滚动 + think 分离 + 卡片渲染）。
 *
 * 复现用户场景：通用代理读取资料并通过官方 subagent 委派 →
 * 进入子代理内部会话 → 验证：
 *   R0 流式期间「正在对话」状态标识出现（消息气泡内 status 行），结束后消失
 *   R1 子会话正文滚动宿主存在且可滚（9 张卡片溢出视口）
 *   R2 正文与深度思考不出现字面 think 标签泄漏（主会话与子会话两半分别断言）
 *   R3 Think 行（深度思考）与工具行（读取文件）按 dsh-web 披露行渲染
 *   R4 折叠摘要为单行截断（ToolCallCard 参数摘要 path: …）
 *   R5 执行顺序渲染合同：深度思考卡先于工具披露行（两者并存时）
 *   R6 全程无渲染进程报错
 * 模型来自环境注入的 provider 目标，provider 不可达则跳过。
 */
import { test, expect, type Page, type ElectronApplication } from '@playwright/test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { probeRealModel, resolveRealModelTarget, seedRealModelProvider, writeRealModelBindings, type RealModelTarget } from '../helpers/model-preflight'
import { rmWithRetry } from '../helpers/cleanup'
import { factoryToolBindingsWith } from './fixtures/factory-json'
import { novelDir as resolveNovelDir } from './helpers/workspace'
import { encryptTestSecret } from './helpers/mock-credentials'
import { e2eResultsRoot, launchElectronApp } from './helpers/electron-session'
import { expandChatProcess } from './helpers/chat-process'

/** 环境注入的 provider 目标；未配置时整组跳过。 */
let realModel: RealModelTarget | null = null

// 会话独立 userData 目录：避免共享 ~/.inkmind 被并发/孤儿实例污染
let configDir = ''
let configFile = ''

let app: ElectronApplication
let page: Page
let workspaceRoot: string
const uiErrors: string[] = []

// 文件级预检：解析环境注入的 provider 目标；未配置时整组跳过。
test.beforeAll(async () => {
  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')
})
// 逐用例预检：e2e 全量跨数十分钟，通道可能中途限流/下线（文件级预检覆盖不到）；
// 不可用窗内逐用例 skip，流式劣化交由用例级超时与既有重试模式兜底
test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test.describe('子代理会话视图：滚动与 think 分离', () => {
  test.beforeAll(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'e2e-sub-userdata-'))
    configFile = join(configDir, 'config.json')
    workspaceRoot = await mkdtemp(join(tmpdir(), 'e2e-sub-'))
    await writeFile(configFile, JSON.stringify({ workspaceRoot, novels: [], uiPreferences: {} }), 'utf-8')

    app = await launchElectronApp(configDir)
    page = await app.firstWindow()
    const audit = (target: Page) => {
      target.on('console', m => { if (m.type() === 'error') uiErrors.push(`console.error: ${m.text()}`) })
      target.on('pageerror', e => uiErrors.push(`pageerror: ${e.message}`))
    }
    audit(page)
    app.on('window', audit)
    await page.evaluate(() => localStorage.clear()).catch(e => {
      // 清理失败不影响用例，但记录诊断（不计入 uiErrors 断言）
      console.warn('[sub-session-view] localStorage.clear() 失败:', e instanceof Error ? e.message : e)
    })
  })

  test.afterAll(async () => {
    // beforeAll 失败时 app 可能未赋值：守卫避免二次 TypeError 掩盖根因（与 floating-assistant-real 一致）
    try { if (app) await app.close() } finally {
      // Windows 句柄可能未释放：清理失败不掩盖原始 close 错误
      await rmWithRetry(configDir).catch(() => undefined)
      await rmWithRetry(workspaceRoot).catch(() => undefined)
    }
  })

  test('子会话视图滚动可用且 think 归入深度思考行', async () => {
    // 最坏单轮 = 流式状态出现 30s + 消失 200s + 委派轮询 5s + 卡片状态循环 400s ≈ 635s；
    // 3 轮委派纠偏 + 2 轮子会话纠偏 ≈ 5×635s：预算放宽到 3200s（真实模型延迟不可控），
    // 保证全局超时不先于 expect(ok)/hasToolRow 等针对性断言触发
    test.setTimeout(3_200_000)

    await expect(page.locator('.novel-list-view')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '新建小说' }).first().click()
    const dialog = page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
    await expect(dialog).toBeVisible()
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill('子会话视图测试')
    await dialog.getByRole('button', { name: /创建/ }).click()
    const card = page.locator('.novel-card').filter({ hasText: '子会话视图测试' })
    await expect(card).toBeVisible({ timeout: 10_000 })
    const opened = app.waitForEvent('window')
    await card.click()
    page = await opened
    await expect(page.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })

    // ── 写入配置（general 使用 DeepSeek Harness 官方 subagent） ──
    const agentDir = join(workspaceRoot, '.inkmind')
    await mkdir(join(agentDir, 'agents'), { recursive: true })
    await mkdir(join(resolveNovelDir({ workspaceRoot, configFile }, '子会话视图测试'), '资料库'), { recursive: true })
    await writeFile(join(resolveNovelDir({ workspaceRoot, configFile }, '子会话视图测试'), '资料库', 'README.md'), '# 资料库\n测试用世界观资料。', 'utf-8')
    // 真实模型夹具：绑定 + （provider 车道）models.json 供应商条目与 auth.json 真密文凭据
    if (realModel) {
      await writeRealModelBindings(agentDir, realModel)
      await seedRealModelProvider(agentDir, realModel, plain => encryptTestSecret(app, plain))
    }
    // 工具绑定夹具以仓库 defaults/ 全量绑定表为基底仅覆盖 general 条目（新架构：工作空间 agents/ 全量文件
    // 即运行时真源，启动已完成出厂种子，夹具写入 = 直接覆盖种子副本；全量文件不再与出厂合并）。
    await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify(
      await factoryToolBindingsWith({}), null, 2), 'utf-8')

    // ── 发起含子会话委派的生成 ──
    const toggle = page.getByRole('button', { name: 'AI 助手' })
    if (await page.locator('.workspace-panel.open').count() === 0) await toggle.click()
    await expect(page.locator('.workspace-panel.open')).toBeVisible()
    const delegationPrompt = '请先调用 read 工具读取 资料库/README.md，然后调用 subagent 工具。description 使用「整理世界观摘要」，prompt 必须完整且强制说明：' +
      '（1）必须先调用 read 工具读取 资料库/README.md；（2）随后必须调用 write 提交一份简短摘要到 设计/世界观/摘要.md；' +
      '（3）禁止跳过工具调用直接回答；（4）最终回复不少于 800 字、至少分 8 个自然段，逐条展开世界观要点。'

    // 发送前等待上一轮真正收口：子代理结果回灌会续起「后台续行轮」，此窗口内新消息会被并入该轮
    // （steer），R0 的 turn-status 前提不成立（并入是既定语义，不是缺陷；不等会把测试自己的时序当成产品失败）。
    // 后台续行轮不产生 turn-status，但它的助手气泡以 .is-streaming 渲染，故空闲判据必须同时看三类信号。
    async function waitForIdle(): Promise<void> {
      await expect.poll(async () => {
        const runningCards = await page.locator('.sub-agent-card[data-state="running"]').count()
        const statusRow = await page.locator('.chat-message-list .turn-status').count()
        const streamingMessages = await page.locator('.chat-message-list .is-streaming').count()
        return runningCards + statusRow + streamingMessages
      }, { timeout: 600_000, intervals: [2_000] }).toBe(0)
    }

    async function sendTurn(text: string): Promise<'ok' | 'retry'> {
      await waitForIdle()
      // 发送前记录卡片数量：只读取本轮新增的卡片，避免命中上一轮的陈旧卡片（假阳性）
      const before = await page.locator('.sub-agent-card').count()
      await page.locator('.workspace-panel .chat-textarea textarea').fill(text)
      await page.locator('.send-btn').click()
      // ── R0：本轮运行标识 ──
      // 新轮：.turn-status 行出现（思考中）并在收口后消失。
      // 并入后台续行轮（子代理结算回灌，既定语义）：不产生 turn-status，助手气泡以 .is-streaming 表示运行。
      // 两种形态都等到「无运行信号」再进入下一步；两者皆无（极快回合）也按已收口处理。
      const streamingStatus = page.locator('.chat-message-list .turn-status').first()
      const startedAsTurn = await expect(streamingStatus).toBeVisible({ timeout: 30_000 }).then(() => true).catch(() => false)
      if (startedAsTurn) {
        await expect(streamingStatus).toHaveText(/(思考中)/)
        await expect(streamingStatus).not.toBeVisible({ timeout: 200_000 })
      } else {
        console.warn('[sub-session-view] 本轮无 turn-status：消息并入在途后台续行轮，等待其收口')
        await expect.poll(async () => page.locator('.chat-message-list article.is-streaming').count(), { timeout: 400_000, intervals: [1_000] }).toBe(0)
      }
      // 真实模型可能忽略委派指令直接回答：本轮是否新增子会话卡片决定是否需要纠偏轮
      const delegated = await expect.poll(() => page.locator('.sub-agent-card').count(), { timeout: 5_000, intervals: [500] })
        .toBeGreaterThan(before).then(() => true).catch(() => false)
      if (!delegated) return 'retry'
      // 子会话完成/失败都立即返回，由调用方决定是否纠偏（模型侧失败同样重试）；
      // count 已确认大于 before，last() 必为本轮新增卡片
      const deadline = Date.now() + 400_000
      while (Date.now() < deadline) {
        const stateText = await page.locator('.sub-agent-card').last().locator('.agent-card-header [role="status"]').textContent().catch(() => '')
        if (stateText?.includes('已完成')) return 'ok'
        if (stateText?.includes('失败')) return 'retry'
        await page.waitForTimeout(3000)
      }
      return 'retry'
    }

    // 真实模型偶发忽略 subagent 指令或子会话失败：最多三轮（首轮 + 两轮纠偏）
    let ok = false
    for (let i = 0; i < 3 && !ok; i++) {
      ok = (await sendTurn(i === 0
        ? delegationPrompt
        : '上一次未成功完成子会话。请重新调用 subagent 工具，description 使用「整理世界观摘要」，prompt 必须强制子会话：先调用 read 读取 资料库/README.md，再调用 write 写入 设计/世界观/摘要.md，且最终回复不少于 800 字、分 8 个自然段。')) === 'ok'
    }
    expect(ok).toBe(true)

    // ── R2（主会话）：消息无字面 think 标签泄漏 ──
    // 必须在进入子会话视图之前断言：子会话视图与主消息列表互斥渲染（v-if/v-else），
    // 子会话视图打开后 .chat-message-list 只含子会话内容，主会话气泡从未被检查
    const mainChatText = await page.locator('.chat-message-list').textContent()
    expect(mainChatText).not.toContain('<think>')
    expect(mainChatText).not.toContain('</think>')
    expect(mainChatText).not.toContain('<thinking>')
    expect(mainChatText).not.toContain('</thinking>')

    // ── 进入子代理内部会话；子会话偶发跳过工具调用时最多补两轮纠偏（与用例开头 setTimeout 预算声明一致），
    // 每轮纠偏的结果都由下一次进入卡片检查兑现；最后一次检查失败后不再纠偏（结果无人检查，纯烧模型预算） ──
    const inspector = page.locator('.sub-session-view')
    let hasToolRow = false
    for (let attempt = 0; attempt < 3 && !hasToolRow; attempt++) {
      // 过程组正文默认收起：展开整轮过程与过程组后子会话卡片才可见
      await expandChatProcess(page.locator('.workspace-panel.open'))
      const enterButton = page.locator('.sub-agent-card').last().getByText('进入子代理会话')
      await expect(enterButton).toBeVisible({ timeout: 10_000 })
      await enterButton.click()
      await expect(inspector).toBeVisible()
      hasToolRow = await expect(inspector.locator('.tool-row').first()).toBeVisible({ timeout: 8_000 }).then(() => true).catch(() => false)
      if (!hasToolRow && attempt < 2) {
        await inspector.locator('.crumb-back').click()
        await expect(inspector).toBeHidden()
        const correction = await sendTurn('上一次子会话没有调用任何工具，违反强制要求。请重新调用 subagent 工具，其 prompt 必须强制子会话：先调用 read 读取 资料库/README.md，再调用 write 写入 设计/世界观/摘要.md，且最终回复不少于 800 字、分 8 个自然段。')
        // 纠偏轮返回值显式处理：'retry'（未新增卡片/子会话失败）时下一轮点击的仍是陈旧卡片，
        // 最终失败会表现为「无工具行」——此警告把真实根因留在测试输出中
        if (correction === 'retry') console.warn('[sub-session-view] 纠偏轮未成功委派子会话（sendTurn 返回 retry）')
      }
    }
    expect(hasToolRow).toBe(true)

    // ── R1：滚动宿主存在且内容溢出可滚 ──
    const scrollInfo = await inspector.locator('.sub-session-body').evaluate((el: HTMLElement) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      overflowY: getComputedStyle(el).overflowY,
    }))
    expect(scrollInfo.overflowY).toBe('auto')
    // 9 张卡片必然溢出视口：溢出成立才可滚
    expect(scrollInfo.scrollHeight).toBeGreaterThan(scrollInfo.clientHeight)
    // 滚动真实生效：设置 scrollTop 后回读非零
    await inspector.locator('.sub-session-body').evaluate((el: HTMLElement) => { el.scrollTop = 0 })
    await inspector.locator('.sub-session-body').evaluate((el: HTMLElement) => { el.scrollTop = el.scrollHeight })
    const scrollTopAfter = await inspector.locator('.sub-session-body').evaluate((el: HTMLElement) => el.scrollTop)
    expect(scrollTopAfter).toBeGreaterThan(0)

    // ── R2（子会话）：正文无 think 标签泄漏 ──
    const subText = await inspector.textContent()
    expect(subText).not.toContain('<think>')
    expect(subText).not.toContain('</think>')
    expect(subText).not.toContain('<thinking>')
    expect(subText).not.toContain('</thinking>')

    // ── R3：深度思考卡片（卡片折叠 + 状态徽标）与工具披露行渲染 ──
    // 深度思考行取决于模型是否产出推理内容：保留条件但显式记录 0 行情况，避免与渲染失败混淆
    const reasoningCount = await inspector.locator('.reasoning-row').count()
    if (reasoningCount === 0) {
      console.warn('[sub-session-view] 子会话未渲染 .reasoning-row（模型可能未产出深度思考）')
    }
    if (reasoningCount > 0) {
      const thinkCard = inspector.locator('.reasoning-row').first()
      await expect(thinkCard.locator('.disclosure-title')).toHaveText('思考')
      await expect(thinkCard.locator('.disclosure-summary')).toBeVisible()
      // 卡片形式：Harness ReasoningRow 24px 披露行（无卡片盒与状态徽标）
      await expect(thinkCard).not.toHaveClass(/agent-card/)
      // 展开：整行点击后正文可见，再点折叠隐藏
      await thinkCard.locator('.disclosure-row').click()
      await expect(thinkCard.locator('.think-body')).toBeVisible()
      await thinkCard.locator('.disclosure-row').click()
      await expect(thinkCard.locator('.think-body')).not.toBeVisible()
    }
    // 工具行：prompt 已明确要求先调用 read 工具，必须渲染至少一行
    const toolRow = inspector.locator('.tool-row').first()
    await expect(toolRow).toBeVisible({ timeout: 10_000 })
    await expect(toolRow.locator('.disclosure-title')).toBeVisible()
    // R4：折叠摘要是单行截断（dsh-web DisclosureRow 几何）
    const summaryGeom = await toolRow.locator('.disclosure-summary').evaluate((el: HTMLElement) => ({
      nowrap: getComputedStyle(el).whiteSpace,
      overflow: getComputedStyle(el).overflow,
    }))
    expect(summaryGeom.nowrap).toBe('nowrap')
    expect(summaryGeom.overflow).toBe('hidden')
    // 展开：IN/OUT 卡渲染
    await toolRow.locator('.disclosure-row').click()
    await expect(toolRow.locator('.io-card')).toBeVisible()

    // ── R5：执行顺序渲染合同——深度思考卡必须先于工具披露行（两者并存时） ──
    if (reasoningCount > 0) {
      const ordered = await inspector.evaluate(el => {
        const think = el.querySelector('.reasoning-row')
        const tool = el.querySelector('.tool-row')
        if (!think || !tool) return true
        return Boolean(think.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING)
      })
      expect(ordered).toBe(true)
    }

    // ── 截图存证 ──
    await inspector.screenshot({ path: join(e2eResultsRoot, 'sub-session-view.png') })

    // ── R6：全程无渲染进程报错 ──
    const meaningful = uiErrors.filter(e => !/source map|Sourcemap|DevTools|favicon/i.test(e))
    expect(meaningful).toEqual([])
  })
})
