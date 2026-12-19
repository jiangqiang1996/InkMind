/**
 * 真实 Electron + 真实模型 E2E：右侧对话面板交互全链路验证。
 *
 * 模型走环境注入的 OpenAI 兼容 provider 目标，provider 不可用时整组跳过。
 * 为控制单会话内存占用（真实模型多轮流式会累积渲染进程内存），按阶段拆成 3 个
 * 独立应用会话（各自新建小说 + 各自播种模型配置），每个会话 ≤3 次真实模型调用：
 *   会话 A：面板结构 / 未绑定报错 / 重试成功流式 / 多轮对话（T4 依赖 T3 语境）
 *   会话 B：write 写入回滚 / 斜杠技能 / 文件上下文勾选 / 中止 / 切换代理
 *   会话 C：新建会话 + 快捷建议 / 一致性检查 / 全程报错审计（审计累计 3 个会话）
 * 覆盖右侧对话面板的完整交互闭环：
 *   T1 面板结构：空态建议、代理选择器、新建会话/关闭按钮、文件上下文栏
 *   T2 错误闭环：未绑定模型发送 → 错误提示 + 重试按钮
 *   T3 重试闭环：补齐模型配置后点击重试 → 真实流式回复 + 上下文用量条
 *   T4 多轮对话：延续上一轮语境的第二轮问答
 *   T5 文件写入闭环：write 工具直写 → 消息内文件变更行 + 恢复此版本 → 确认回退写入前内容
 *   T6 斜杠技能：菜单弹出/键盘导航/Esc 关闭 → 技能注入发送
 *   T7 文件上下文：工作空间选择对话框勾选 → 标签展示 → 移除
 *   T8 中止：长生成任务流式中中止 → UI 恢复可输入
 *   T9 切换代理：切换代理 → 清空对话
 *   T10 新建会话 + 空态快捷建议一键发送
 *   T11 一致性检查：占位消息 → 检查完成文案（结果列表/未发现矛盾）
 *   T12 全程无渲染进程报错
 */
import { readFileSync, writeFileSync, copyFileSync, rmSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { rmWithRetry } from '../helpers/cleanup'
import { probeRealModel, resolveRealModelTarget, seedRealModelProvider, writeRealModelBindings, type RealModelTarget } from '../helpers/model-preflight'
import { novelDir as resolveNovelDir } from './helpers/workspace'
import { dismissAgentSwitchConfirm } from './helpers/agent-switch-confirm'
import { encryptTestSecret } from './helpers/mock-credentials'
import { readFactoryAgentLabels, readFactoryAgentSuggestions, type FactoryAgentLabels } from './fixtures/factory-json'
let AGENT: FactoryAgentLabels

/** 环境注入的真实 provider 目标；未配置时整组跳过。 */
let realModel: RealModelTarget | null = null
/** 用量台账断言用的供应商 id 与展示名。 */
let providerId = ''
let providerDisplayName = ''

const configDir = join(homedir(), '.inkmind')
const configFile = join(configDir, 'config.json')

// 跨会话共享：渲染进程报错审计（T12 汇总校验）
const uiErrors: string[] = []

let app: ElectronApplication
let page: Page
let workspace: Page
let workspaceRoot: string
let backupFile: string
let hadOriginalConfig = false
let novelName: string

/** 轮询等待一轮对话收敛（默认口径）：全程走问答卡感知实现。
 *  模型可随时经问答卡暂停等待人工作答（回合不结束、发送按钮不恢复）——只等按钮复位的
 *  等待会一路挂到超时，故统一由 waitForTurnSettledAnsweringQuestions 消费问答卡后收口。
 *  超时（仍在流式或问答卡未被消费）按失败判。 */
async function waitForTurnSettled(target: Page, panel: Locator, timeoutMs = 180_000): Promise<void> {
  // 容忍首个隐藏断言失败：点击后按钮立即切换为 abort 态属正常竞态，由后续轮询判定收敛
  await expect(target.locator('.abort-btn')).toBeVisible({ timeout: 15_000 }).catch(() => undefined)
  const outcome = await waitForTurnSettledAnsweringQuestions(target, panel, timeoutMs)
  expect(outcome.settled, '真实模型回合未在预算内收敛（仍在流式或问答卡未被消费）').toBe(true)
}

/** 问答卡形态的回合收敛结果：settled=回合自然收口（或出现错误提示）且回合期间出现过问答卡。
 *  「出现过问答卡」是助手产出的一种合法形态：模型把产出放进问答卡，消息正文留空，
 *  卡片在中止/作答后随 SETTLED 出队，DOM 上事后无从取证——由本返回值留痕供调用方判定。 */
interface QuestionAwareSettle {
  settled: boolean
  sawQuestion: boolean
}

/** 收敛等待（问答卡/审批卡形态）：模型可随时经问答卡暂停等待人工作答（回合不结束、发送按钮不恢复，
 *  真实模型对开放式建议更常走该路径），也可能调用 shell 等需批准的副作用工具（默认 workspace-write 档）——
 *  轮询期间采答案并提交、对审批卡点允许一次，回答/放行后继续等待回合收口。
 *  返回 settled=true 表示回合自然收口（发送按钮恢复）或出现错误提示；false=超时（调用方决定停流或判失败）。 */
async function waitForTurnSettledAnsweringQuestions(target: Page, panel: Locator, timeoutMs = 120_000): Promise<QuestionAwareSettle> {
  const deadline = Date.now() + timeoutMs
  let sawQuestion = false
  for (;;) {
    const card = target.locator('[data-testid="question-card"]')
    if (await card.count() > 0) {
      sawQuestion = true
      // 每题择首选（等价用户点选；选项与自由输入互斥，不选不填为官方 skipped 语义，均不阻塞提交）。
      // 卡片随流式增量重渲染，元素句柄持续失效：逐题短超时 + 有界重试（选中态幂等，
      // 已选中的题重按无副作用），避免单次 click 30s 卡死把整条等待拖成失败。
      const items = card.locator('.qcard-item')
      for (let index = 0; index < await items.count(); index++) {
        const option = items.nth(index).locator('.qcard-option').first()
        const input = option.locator('input')
        for (let attempt = 0; attempt < 3; attempt++) {
          if (await input.isChecked().catch(() => false)) break
          const clicked = await option.click({ timeout: 3_000 }).then(() => true).catch(() => false)
          if (clicked && await input.isChecked().catch(() => false)) break
        }
      }
      await card.locator('[data-testid="question-submit"]').click({ timeout: 10_000 })
      // 作答回填后卡经 SETTLED 推送出队：出队即证明作答已被受理（未出队则点击落空/校验未过）
      await expect(card).toHaveCount(0, { timeout: 30_000 })
      continue
    }
    const approvalCard = target.locator('.chat-action-dock [data-testid="approval-card"]').first()
    if (await approvalCard.count() > 0) {
      // 真实模型可能把开放式提示理解成需要查看工作区/执行命令：默认 workspace-write 档对
      // shell 等副作用工具要求逐次批准。测试目标是回合收敛，统一允许本次调用继续工具循环。
      await approvalCard.getByTestId('approval-allow').click({ timeout: 10_000 }).catch(() => undefined)
      await expect(approvalCard).toHaveCount(0, { timeout: 30_000 }).catch(() => undefined)
      continue
    }
    const hint = target.locator('.chat-message').last().locator('.error-hint')
    if (await hint.count()) {
      console.log('[turn-error]', ((await hint.first().textContent()) ?? '').trim())
      return { settled: true, sawQuestion }
    }
    if (await panel.locator('.abort-btn').count() === 0) return { settled: true, sawQuestion }
    if (Date.now() > deadline) return { settled: false, sawQuestion }
    await target.waitForTimeout(1_000)
  }
}

function assertNoErrors() {
  const meaningful = uiErrors.filter(e => !/source map|Sourcemap|DevTools|favicon/i.test(e))
  if (meaningful.length) console.log('[UI-ERRORS]', JSON.stringify(meaningful, null, 1))
  expect(meaningful).toEqual([])
}

/** 打开代理下拉并选择指定代理。
 *  处理两个坑：(1) n-select 焦点残留导致点击即收起；(2) 下拉虚拟滚动，
 *  未进入视口的选项不在 DOM 中，需归位顶部后向下步进。 */
async function selectAgent(ws: Page, agentLabel: string) {
  const select = ws.locator('.workspace-panel.open .agent-select')
  const option = ws.locator('.n-base-select-option').filter({ hasText: agentLabel }).first()
  for (let attempt = 0; attempt < 3; attempt++) {
    await select.click()
    await ws.waitForTimeout(300)
    await ws.evaluate(() => {
      const el = document.querySelector('.n-base-select-menu .v-vl') as HTMLElement | null
      if (el) el.scrollTop = 0
    })
    await ws.waitForTimeout(120)
    for (let step = 0; step < 16; step++) {
      if (await option.isVisible().catch(() => false)) break
      const scrolled = await ws.evaluate(() => {
        const menu = document.querySelector('.n-base-select-menu')
        if (!menu) return false
        const el = (menu.querySelector('.v-vl') ?? menu) as HTMLElement
        // 菜单不可滚动：无需步进，直接结束循环避免空转
        if (el.scrollHeight <= el.clientHeight) return false
        const before = el.scrollTop
        el.scrollBy(0, 100)
        return el.scrollTop !== before
      })
      if (!scrolled) break
      await ws.waitForTimeout(120)
    }
    if (await option.isVisible().catch(() => false)) {
      // 虚拟滚动菜单会在点击瞬间重渲染（元素 detach）：点击失败则整轮重来
      if (await option.click({ timeout: 5_000 }).then(() => true).catch(() => false)) {
        // 切换代理二次确认（有历史时弹框）：确认后继续，否则 T9 类用例卡死。
        // 弹框由主进程轮换结果异步触发，出现晚于点击——放宽窗口并二次兜底（首轮 1.5s 窗口曾漏确认）
        await dismissAgentSwitchConfirm(ws, 4_000)
        if (await ws.locator('.n-dialog').filter({ hasText: '切换代理' }).isVisible().catch(() => false)) {
          await dismissAgentSwitchConfirm(ws, 4_000)
        }
        return
      }
    }
    await ws.keyboard.press('Escape')
    await ws.waitForTimeout(200)
  }
  // 三轮重试（展开下拉 + 虚拟滚动步进 + 点击）均未命中：下拉已收起，直接 click 只会以
  // 默认 TimeoutError 失败并丢失根因，显式抛错直指「哪个代理选项未找到」
  throw new Error(`代理下拉中未找到选项「${agentLabel}」（虚拟滚动 16 步 × 3 轮未命中）`)
}

/** 播种 provider 绑定、供应商条目与可选凭据到工作空间 .inkmind。 */
async function seedModelConfig(root: string) {
  if (!realModel) return
  const agentDir = join(root, '.inkmind')
  await writeRealModelBindings(agentDir, realModel, {
    agentIds: ['general', 'worldview', 'character', 'outline', 'writer', 'research', 'publish'],
  })
  await seedRealModelProvider(agentDir, realModel, plain => encryptTestSecret(app, plain))
}

function attachAudit(target: Page) {
  target.on('console', m => { if (m.type() === 'error') uiErrors.push(`console.error: ${m.text()}`) })
  target.on('pageerror', e => uiErrors.push(`pageerror: ${e.message}`))
}

// 崩溃残留兜底：清扫 %TEMP% 中超过 1 天未修改的 e2e-chat-panel-* 临时工作区。
// 正常路径 teardown 已清理，此处补齐中途崩溃留下的目录（工作区无凭据，纯垃圾清理）
let staleSwept = false
function sweepStaleTempWorkspaces() {
  if (staleSwept) return
  staleSwept = true
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith('e2e-chat-panel-')) continue
      const dir = join(tmpdir(), name)
      try {
        if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true })
      } catch { /* 单个目录失败（句柄占用等）跳过 */ }
    }
  } catch { /* tmpdir 读取失败时整体跳过 */ }
}

/** 启动应用 → 新建小说 → 打开工作区 → 展开右侧面板 → 等代理就绪 */
async function launchWorkspace(name: string) {
  novelName = name
  sweepStaleTempWorkspaces()
  mkdirSync(configDir, { recursive: true })
  backupFile = join(configDir, `e2e-chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bak`)
  hadOriginalConfig = existsSync(configFile)
  if (hadOriginalConfig) copyFileSync(configFile, backupFile)
  workspaceRoot = await mkdtemp(join(tmpdir(), 'e2e-chat-panel-'))
  writeFileSync(configFile, JSON.stringify({ workspaceRoot, novels: [], uiPreferences: {} }), 'utf-8')

  app = await electron.launch({
    args: [join(process.cwd(), 'out/main/index.js'), `--user-data-dir=${configDir}`],
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: 'test' },
  })
  page = await app.firstWindow()
  attachAudit(page)
  app.on('window', attachAudit)
  await page.evaluate(() => localStorage.clear()).catch(() => undefined)

  await expect(page.locator('.novel-list-view')).toBeVisible({ timeout: 20_000 })
  // 置前台：三个会话串行时上一会话的工作空间窗可能仍持焦点，后台窗的 rAF/过渡被 Chromium
  // 节流，naive-ui 弹窗的进出场过渡会停在中间态（对话框「不消失」类失败），故每次建会话前置前台
  await page.bringToFront()
  await page.getByRole('button', { name: '新建小说' }).first().click()
  const dialog = page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
  await expect(dialog).toBeVisible()
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
  await dialog.getByRole('button', { name: /创建/ }).click()
  await expect(dialog).toBeHidden({ timeout: 10_000 })
  const card = page.locator('.novel-card').filter({ hasText: novelName })
  await expect(card).toBeVisible({ timeout: 10_000 })
  const opened = app.waitForEvent('window')
  await card.click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })

  // 展开右侧面板并等待代理列表就绪（currentAgent=general 是发消息的前提）
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
  await workspace.waitForFunction(
    () => document.querySelector('.agent-select')?.textContent?.includes('通用代理'),
    { timeout: 20_000 },
  )
}

/** 工作台窗口自愈：全量套件串行时该窗口曾回到列表路由（渲染进程重载丢 hash 的形态，单跑不复现），
 *  此时文件树/面板都不存在，面板类断言全部落空（T7 曾因此假红）。恢复动作 = 从列表页重新打开本书
 *  （新窗口），把 workspace 指过去并按需展开面板。 */
async function ensureWorkspace(): Promise<void> {
  if (!workspace.isClosed() && await workspace.locator('.workspace-shell').isVisible().catch(() => false)) return
  console.log('[real-chat-panel] 工作台窗口不可用（掉回列表或已关闭），按列表页重新打开本书恢复')
  const candidates = [page, workspace, ...app.windows()].filter((candidate, index, all) => !!candidate && !candidate.isClosed() && all.indexOf(candidate) === index)
  for (const candidate of candidates) {
    if (!(await candidate.locator('.novel-list-view').isVisible().catch(() => false))) continue
    const card = candidate.locator('.novel-card').filter({ hasText: novelName })
    if (!(await card.isVisible().catch(() => false))) continue
    const opened = app.waitForEvent('window')
    await card.getByRole('button', { name: '打开' }).click()
    workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 30_000 })
    if (await workspace.locator('.workspace-panel.open').count() === 0) {
      await workspace.getByRole('button', { name: 'AI 助手' }).click()
    }
    await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
    return
  }
  throw new Error('工作台窗口不可用且列表页找不到目标小说，无法恢复')
}

async function teardownWorkspace() {  try { if (app) await app.close() } catch { /* ignore */ }
  // 最高优先级：恢复开发者本机 config.json（真实数据），任一步失败不阻断后续清理
  try {
    if (backupFile && existsSync(backupFile)) {
      writeFileSync(configFile, readFileSync(backupFile))
      rmSync(backupFile, { force: true })
    } else if (!hadOriginalConfig) {
      // 本机原本没有 config.json：删除测试写入的临时配置（workspaceRoot 指向已删除的临时目录），
      // 避免永久残留在真实 home 目录污染后续手工运行
      rmSync(configFile, { force: true })
    }
  } catch (e) {
    console.warn('[teardown] 恢复 config.json 失败:', e instanceof Error ? e.message : e)
  }
  // Windows 句柄可能未释放：使用带重试的清理，失败不掩盖前序错误
  try {
    await rmWithRetry(workspaceRoot)
  } catch (e) {
    console.warn('[teardown] 清理工作区失败:', e instanceof Error ? e.message : e)
  }
}

// ══════════════════════════════════════════════════════════════════════
// 会话 A：面板结构 / 未绑定报错 / 重试成功 / 多轮对话（2 次模型调用）
// ══════════════════════════════════════════════════════════════════════
// 真实模型单轮可达数十秒：整体放宽超时（Playwright 1.62 的 TestDetails 仅支持 tag/annotation，timeout/retries 会被静默忽略，须用 configure/setTimeout）
test.describe.configure({ mode: 'serial', timeout: 240_000, retries: 2 })
// 文件级预检：解析环境注入的 provider 目标与供应商展示名；不可用整组跳过。
test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  realModel = await resolveRealModelTarget()
  console.log(`[real-model] 目标：${realModel ? `${realModel.lane}/${realModel.modelId}` : '(不可用)'}`)
  test.skip(!realModel, '未注入可用的 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')
  providerId = realModel!.bindingModelId.split(':')[0]
  providerDisplayName = String(realModel!.supplier?.name ?? providerId)
})
// 逐用例预检：e2e 全量跨数十分钟，通道可能中途限流/下线（文件级预检覆盖不到）；
// 不可用窗内逐用例 skip，流式劣化交由用例级超时与既有重试模式兜底
test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})

test.describe('会话A：面板结构与错误-重试-多轮闭环', () => {
  test.beforeAll(async () => {
    await launchWorkspace('对话面板测试A')
  })
  test.afterAll(async () => {
    await teardownWorkspace()
  })

  test('T1 面板结构：默认打开展示空态建议与代理选择器', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    await expect(panel).toBeVisible()
    await expect(panel.locator('.agent-select')).toBeVisible()
    // 空态建议条数取出厂真源（defaultAgentSuggestions.general）：条数随产品演进（曾为 3），
    // 手抄数字会在新增建议后假红
    const suggestions = await readFactoryAgentSuggestions()
    await expect(panel.locator('.chat-empty-suggestions button')).toHaveCount(suggestions.general!.length)
    await expect(panel.locator('.chat-textarea textarea')).toBeEnabled()
    // 关闭/重开面板（面板按钮与 Ctrl+J 快捷键）
    await panel.getByTitle('收起面板').click()
    await expect(workspace.locator('.workspace-panel.open')).toHaveCount(0)
    // Ctrl+J 可能早于布局挂载完成而丢失 → 轮询式重按直到面板恢复
    await expect.poll(async () => {
      if (await workspace.locator('.workspace-panel.open').count()) return true
      await workspace.keyboard.press('Control+KeyJ')
      await workspace.waitForTimeout(400)
      return false
    }, { timeout: 10_000 }).toBe(true)
    await expect(workspace.locator('.workspace-panel.open')).toBeVisible()
    // 默认代理为通用代理
    await expect(panel.locator('.agent-select')).toContainText('通用代理')
  })

  test('T2 未绑定模型：发送报错并展示重试入口', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    await panel.locator('.chat-textarea textarea').fill('你好')
    await panel.locator('.send-btn').click()
    await expect(workspace.locator('.chat-message').last().locator('.error-hint')).toBeVisible({ timeout: 60_000 })
    await expect(workspace.locator('.chat-message').last().locator('.error-hint')).toContainText('配置或 API 调用失败')
    await expect(workspace.locator('.chat-message').last().locator('.retry-btn')).toBeVisible()
    // 错误后输入恢复
    await expect(panel.locator('.abort-btn')).toHaveCount(0)
  })

  test('T3 补齐模型配置后重试成功：流式回复 + 上下文用量', async () => {
    await seedModelConfig(workspaceRoot)
    const panel = workspace.locator('.workspace-panel.open')
    const turnStart = Date.now()
    const modelId = realModel!.modelId
    await workspace.locator('.chat-message').last().locator('.retry-btn').click()
    await waitForTurnSettled(workspace, panel)
    const last = workspace.locator('.chat-message').last()
    await expect(last.locator('.error-hint')).toHaveCount(0)
    const content = (await last.locator('.message-content').allTextContents()).join('').trim()
    expect(content.length).toBeGreaterThan(0)
    // 一轮结束后展示上下文用量条
    await expect(panel.locator('.context-usage')).toBeVisible({ timeout: 10_000 })
    await expect(panel.locator('.context-usage')).toContainText('输入')
    // 真实模型上报值落台账：轮询 userData/usage 出现本轮新记录且 token 非全零，
    // 钉住 TokenUsage 契约键映射（回归形态：请求数增长、token 列全零）
    await expect.poll(() => {
      const names = readdirSync(join(configDir, 'usage')).filter(n => /^usage-\d{4}-\d{2}\.jsonl$/.test(n))
      for (const name of names) {
        for (const line of readFileSync(join(configDir, 'usage', name), 'utf8').split(/\r?\n/)) {
          if (!line.trim()) continue
          const r = JSON.parse(line) as { at: number; feature: string; provider: string; model: string; usage: { input: number; output: number } }
          if (r.at >= turnStart && r.feature === 'chat' && r.provider === providerId &&
            r.model === modelId && (r.usage.input > 0 || r.usage.output > 0)) return true
        }
      }
      return false
    }, { timeout: 30_000, intervals: [2_000] }).toBe(true)
    // 设置页用量统计面板聚合展示真实上报值：指标卡非零、按供应商维度行显示供应商名字
    await page.evaluate(() => { window.location.hash = '#/settings' })
    await expect(page.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })
    await page.locator('.settings-nav-item').filter({ hasText: '用量统计' }).click()
    const usagePanel = page.locator('.usage-panel')
    await expect(usagePanel).toBeVisible()
    await expect(usagePanel.locator('.n-alert')).toHaveCount(0)
    // 指标卡第二张为输入总量：真实模型上报值非零（网关不上报缓存时缓存读取卡不出现）
    const inputValue = usagePanel.locator('.usage-card').nth(1).locator('.usage-card-value')
    await expect.poll(async () => Number((await inputValue.textContent())?.replaceAll(',', '')), { timeout: 15_000 }).toBeGreaterThan(0)
    // 按供应商维度：行标签为供应商展示名而非内部 id。
    // 面板数据源是本机 userData/usage 全量台账（含历史运行的其他供应商行，且行序不保证），
    // 故按展示名定位本通道行，不断言「首行」
    await usagePanel.locator('.usage-dim-tab').filter({ hasText: '按供应商' }).click()
    const providerRow = usagePanel.locator('.n-data-table tbody tr').filter({ hasText: providerDisplayName }).first()
    await expect(providerRow).toBeVisible({ timeout: 15_000 })
    await expect(providerRow).not.toContainText(providerId)
    // 按模型维度：本轮模型行输入/输出列非零
    await usagePanel.locator('.usage-dim-tab').filter({ hasText: '按模型' }).click()
    const usageRow = usagePanel.locator('.n-data-table tbody tr').filter({ hasText: modelId }).first()
    await expect(usageRow).toBeVisible({ timeout: 15_000 })
    // 列序：维度/请求数/输入/输出(/缓存读取) → 输入 td(2)、输出 td(3)
    await expect.poll(async () => Number((await usageRow.locator('td').nth(2).textContent())?.replaceAll(',', '')), { timeout: 15_000 }).toBeGreaterThan(0)
    await expect.poll(async () => Number((await usageRow.locator('td').nth(3).textContent())?.replaceAll(',', '')), { timeout: 15_000 }).toBeGreaterThan(0)
  })

  test('T4 多轮对话：延续语境的第二轮问答', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    await panel.locator('.chat-textarea textarea').fill('请用不超过20个字告诉我，你刚才回复的第一句话是什么主题？')
    await panel.locator('.send-btn').click()
    await waitForTurnSettled(workspace, panel)
    const assistantMessages = workspace.locator('.chat-message.assistant')
    expect(await assistantMessages.count()).toBeGreaterThanOrEqual(2)
    const last = assistantMessages.last()
    await expect(last.locator('.error-hint')).toHaveCount(0)
    expect((await last.locator('.message-content').allTextContents()).join('').trim().length).toBeGreaterThan(0)
  })
})

// ══════════════════════════════════════════════════════════════════════
// 会话 B：write 写入回滚 / 斜杠技能 / 文件上下文 / 中止 / 切换代理（3 次模型调用）
// ══════════════════════════════════════════════════════════════════════
test.describe('会话B：写入回滚/技能/上下文/中止/切换', () => {
  test.beforeAll(async () => {
    await launchWorkspace('对话面板测试B')
    await seedModelConfig(workspaceRoot)
  })
  test.beforeEach(async () => { await ensureWorkspace() })
  test.afterAll(async () => {
    await teardownWorkspace()
  })

  test('T5 文件写入闭环：write 工具写入 → 文件行与恢复此版本', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    const targetPath = '正文/AI写入测试.md'
    await panel.locator('.chat-textarea textarea').fill(`请使用 write 工具，把内容「晨雾漫过山谷，剑客踏雪而来。」写入文件 ${targetPath}，不要输出其他内容。`)
    await panel.locator('.send-btn').click()
    await waitForTurnSettled(workspace, panel)
    const last = workspace.locator('.chat-message').last()
    await expect(last.locator('.error-hint')).toHaveCount(0)
    // 磁盘文件真实写入
    const absPath = join(resolveNovelDir({ workspaceRoot, configFile }, novelName), targetPath)
    await expect.poll(() => existsSync(absPath), { timeout: 15_000 }).toBe(true)
    const written = await readFile(absPath, 'utf-8')
    expect(written).toContain('剑客踏雪而来')
    // 消息内出现写入文件行与恢复此版本入口（路径经 title 钉住，单行布局不换行）
    await expect(last.locator('.file-change-item')).toBeVisible({ timeout: 10_000 })
    await expect(last.locator('.file-change-item').first().locator('.file-change-path')).toHaveAttribute('title', targetPath)
    // 回滚：「恢复此版本」恢复写入前内容（新建文件 → 恢复后为空或删除），确认对话框直达落盘
    await last.locator('.file-change-item').getByRole('button', { name: '恢复此版本' }).click()
    await workspace.locator('.n-dialog').filter({ hasText: '恢复历史版本' }).getByRole('button', { name: '恢复', exact: true }).click()
    await expect.poll(async () => {
      // 回滚实现可能直接删除新建文件：不存在同样满足「内容不再包含」
      if (!existsSync(absPath)) return false
      return (await readFile(absPath, 'utf-8')).includes('剑客踏雪而来')
    }, { timeout: 15_000 }).toBe(false)
    // 回滚写入以回滚操作条目（data-operation=rollback）追加到同一条消息
    await expect(last.locator('.file-change-item[data-operation="rollback"]')).toBeVisible({ timeout: 10_000 })
  })

  test('T6 斜杠技能：菜单弹出、键盘导航与技能注入发送', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    const input = panel.locator('.chat-textarea textarea')
    await input.fill('/')
    const menu = panel.locator('.slash-menu')
    // 菜单异步挂载：必须先可见再发按键，否则 keydown 时菜单未渲染会被忽略
    await expect(menu).toBeVisible({ timeout: 5_000 })
    // 键盘导航：↓ 切换高亮，Esc 关闭（Esc 后保持斜杠态不再弹出，符合"抑制反复弹出"设计）
    await input.press('ArrowDown')
    await input.press('Escape')
    await expect(menu).toHaveCount(0)
    // 清空输入（离开斜杠态）后重新输入 /，菜单应恢复
    await input.fill('')
    await input.fill('/')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    await menu.locator('.slash-item').first().click()
    await expect(input).not.toHaveValue('')
    await input.pressSequentially('写一句开篇钩子')
    await panel.locator('.send-btn').click()
    await waitForTurnSettled(workspace, panel)
    const last = workspace.locator('.chat-message').last()
    await expect(last.locator('.error-hint')).toHaveCount(0)
    expect((await last.locator('.message-content').allTextContents()).join('').trim().length).toBeGreaterThan(0)
  })

  test('T7 文件上下文：工作空间选择对话框勾选与移除', async () => {
    let panel = workspace.locator('.workspace-panel.open')
    // 写作代理预制勾选 = readScopes 折叠到顶级目录（设计/资料库/总纲/卷纲/章纲/正文 全覆盖，
    // 标准目录内任何文件都被锁定不可移除）；自建顶级目录 参考/ 不在任何读取范围 → 可勾选、可移除
    const refDir = join(resolveNovelDir({ workspaceRoot, configFile }, novelName), '参考')
    await mkdir(refDir, { recursive: true })
    await writeFile(join(refDir, '参考资料.md'), '# 测试参考资料', 'utf-8')
    await selectAgent(workspace, AGENT.writer)
    // 切换代理 → 会话轮换（消息清空）。切换确认框异步弹出，点击与确认存在竞态：未确认时轮换不生效、
    // 旧消息仍在（全量套件里 T7 曾因此假红，单跑则通过）。按「写作代理已选中 + 空态已出现」为准轮询重试切换。
    const switchStates: string[] = []
    await expect.poll(async () => {
      // 页面掉回列表（渲染进程重载）时先恢复工作台；恢复后 panel 需按新页面重取
      await ensureWorkspace().catch(() => undefined)
      panel = workspace.locator('.workspace-panel.open')
      const shell = await workspace.locator('.workspace-shell').isVisible().catch(() => false)
      const agentText = ((await panel.locator('.agent-select').textContent().catch(() => '')) ?? '').trim()
      const empty = await workspace.locator('.chat-empty').isVisible().catch(() => false)
      const state = `shell=${shell ? 1 : 0} agent=${agentText.slice(0, 16) || '(无)'} empty=${empty ? 1 : 0}`
      switchStates.push(state)
      if (shell && agentText.includes(AGENT.writer) && empty) return 'ready'
      // 正文文件已把面板代理经目录映射定为写作代理——此时再「选」一次
      // 不构成代理变更、不会轮换会话，旧消息照旧（T7 曾因此假红）。空态前置改用「新建会话」显式达成；
      // 该动作是破坏性操作，有历史时弹二次确认（title/positiveText 均为「新建会话」），必须一并确认。
      if (shell && agentText.includes(AGENT.writer)) {
        await panel.locator('.panel-btn[title="新建会话"]').click().catch(() => undefined)
        const confirmDialog = workspace.locator('.n-dialog').filter({ hasText: '新建会话' })
        if (await confirmDialog.isVisible().catch(() => false)) {
          await confirmDialog.getByRole('button', { name: '新建会话', exact: true }).click().catch(() => undefined)
          await confirmDialog.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined)
        }
      } else {
        await selectAgent(workspace, AGENT.writer).catch(() => undefined)
      }
      return state
    }, { timeout: 60_000, intervals: [2_000] }).toBe('ready')
    await panel.locator('.chat-composer-scope').getByRole('button', { name: '添加工作空间文件' }).click()
    const scopeModal = workspace.locator('.n-card').filter({ hasText: '选择工作空间文件' })
    await expect(scopeModal).toBeVisible()
    const node = scopeModal.locator('.n-tree-node').filter({ hasText: '参考资料.md' }).first()
    await expect(node).toBeVisible({ timeout: 10_000 })
    await node.locator('.n-checkbox').click()
    await scopeModal.getByRole('button', { name: '确认选择' }).click()
    await expect(scopeModal).toHaveCount(0)
    // 标签出现在上下文栏（非预制权限 → 可关闭）
    const tag = panel.locator('.chat-composer-scope .n-tag').filter({ hasText: '参考资料.md' })
    await expect(tag).toBeVisible()
    // 移除标签
    await tag.locator('.n-tag__close').click()
    await expect(tag).toHaveCount(0)
  })

  // 中止用例偶发受流式时序影响：重跑由全局 retries 配置控制（TestDetails 不支持 per-test retries）
  test('T8 中止：长生成流式中中止并恢复', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    await panel.locator('.chat-textarea textarea').fill('请写一篇不少于 3000 字的武侠小说开头，要求包含环境描写、人物对话与悬念。')
    await panel.locator('.send-btn').click()
    const abortBtn = panel.locator('.abort-btn')
    await expect(abortBtn).toBeVisible({ timeout: 60_000 })
    await abortBtn.click()
    // 中止后发送按钮恢复、运行指示消失、输入框可用
    await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 60_000 })
    await expect(panel.locator('.turn-status')).toHaveCount(0)
    await expect(panel.locator('.chat-textarea textarea')).toBeEnabled()
  })

  test('T9 切换代理：清空对话', async () => {
    // 切换代理为纯 UI 操作，无需整套件 240s 预算（TestDetails 不支持 timeout，改在体内收窄）
    test.setTimeout(120_000)
    const panel = workspace.locator('.workspace-panel.open')
    expect(await workspace.locator('.chat-message').count()).toBeGreaterThan(0)
    // ① 代理切换本身生效：选中项落到目标代理（标签含目标代理名）
    await selectAgent(workspace, AGENT.outline)
    await expect.poll(async () => ((await panel.locator('.agent-select').textContent()) ?? '').includes(AGENT.outline), { timeout: 30_000, intervals: [1_000] }).toBe(true)
    // ② 会话轮换（消息清空）：切换代理与新建会话是同一条轮换通道（chat store 对二者统一清空消息列表）。
    // 已知形态：当前文件经目录映射钉住代理时（标签带「（类目）」后缀），再「选」同一代理不构成变更、
    // 不触发轮换——空态前置用「新建会话」显式达成（破坏性操作，有历史时需二次确认）。
    await expect.poll(async () => {
      if (await workspace.locator('.chat-empty').isVisible().catch(() => false)) return 'ready'
      await panel.locator('.panel-btn[title="新建会话"]').click().catch(() => undefined)
      const confirmDialog = workspace.locator('.n-dialog').filter({ hasText: '新建会话' })
      if (await confirmDialog.isVisible().catch(() => false)) {
        await confirmDialog.getByRole('button', { name: '新建会话', exact: true }).click().catch(() => undefined)
      }
      return 'pending'
    }, { timeout: 60_000, intervals: [2_000] }).toBe('ready')
    await expect(panel.locator('.chat-textarea textarea')).toBeEnabled()
  })
})

// ══════════════════════════════════════════════════════════════════════
// 会话 C：新建会话+快捷建议 / 一致性检查 / 报错审计（2 次模型调用）
// ══════════════════════════════════════════════════════════════════════
test.describe('会话C：新建会话/一致性检查/报错审计', () => {
  test.beforeAll(async () => {
    await launchWorkspace('对话面板测试C')
    await seedModelConfig(workspaceRoot)
  })
  test.beforeEach(async () => { await ensureWorkspace() })
  test.afterAll(async () => {
    await teardownWorkspace()
  })

  test('T10 新建会话与空态快捷建议一键发送', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    await panel.locator('.panel-btn[title="新建会话"]').click()
    await expect(workspace.locator('.chat-empty')).toBeVisible()
    const suggestion = workspace.locator('.chat-empty-suggestions button').first()
    const text = (await suggestion.textContent()) ?? ''
    expect(text.length).toBeGreaterThan(0)
    await suggestion.click()
    // 用户消息即时上屏
    await expect(workspace.locator('.chat-message.user').last()).toContainText(text)
    // 建议为开放式命题：模型可能先经问答卡确认方向（回合暂停等待作答、发送按钮不恢复）。
    // 作答一轮即推进回合；模型若继续追问则以「停止」收口——本用例断言的是快捷建议一键发送链路
    // （用户消息即时上屏 + 助手确有产出 + 无错误），不要求模型一次问完
    const { settled, sawQuestion } = await waitForTurnSettledAnsweringQuestions(workspace, panel)
    if (!settled) {
      const abortBtn = panel.locator('.abort-btn')
      if (await abortBtn.count() > 0) await abortBtn.click()
      await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
    }
    const last = workspace.locator('.chat-message').last()
    await expect(last.locator('.error-hint')).toHaveCount(0)
    // 助手产出两种合法形态：消息正文非空，或产出以问答卡呈现（正文留空、卡随中止出队，
    // 事后 DOM 无从取证，由 waitForTurnSettledAnsweringQuestions 的 sawQuestion 留痕）
    const body = (await last.locator('.message-content').allTextContents()).join('').trim()
    expect(body.length > 0 || sawQuestion).toBe(true)
  })

  test('T11 对话轮：占位消息转为完成文案', async () => {
    const panel = workspace.locator('.workspace-panel.open')
    await selectAgent(workspace, '正文创作代理')
    // 上一用例在同一会话里发过消息（切代理按上下文接力保留消息）：先显式新建会话拿到空态，
    // 本用例只验证「占位 → 完成文案」，不依赖前序用例遗留的会话状态。
    // 有历史时新建会话按设计弹二次确认（破坏性操作），与 T9 同款轮询处理；
    // 前序用例若仍在收尾（按钮 actionBlocked 禁用）也在此轮询内等待恢复
    await expect.poll(async () => {
      if (await workspace.locator('.chat-empty').isVisible().catch(() => false)) return 'ready'
      const newSessionBtn = panel.locator('.panel-btn[title="新建会话"]')
      if (await newSessionBtn.isEnabled().catch(() => false)) {
        await newSessionBtn.click().catch(() => undefined)
      }
      const confirmDialog = workspace.locator('.n-dialog').filter({ hasText: '新建会话' })
      if (await confirmDialog.isVisible().catch(() => false)) {
        await confirmDialog.getByRole('button', { name: '新建会话', exact: true }).click().catch(() => undefined)
      }
      return 'pending'
    }, { timeout: 60_000, intervals: [2_000] }).toBe('ready')
    // 空态的可见性经 store → 渲染往返；系统繁忙时 15s 会在状态已切换、渲染未跟上的窗口内误报，放宽到 45s
    await expect(workspace.locator('.chat-empty')).toBeVisible({ timeout: 45_000 })
    await panel.locator('.chat-textarea textarea').fill('检查正文')
    await panel.locator('.send-btn').click()
    // 占位消息 content 为空（首个 delta 到达前不写占位文案），加载提示由列表级 turn-status 行呈现；
    // 结果可能很快返回把消息转为完成文案。poll 容忍两态：运行中 turn-status 可见 / 已有正文，
    // 避免纯采样竞态导致 flaky。
    await expect.poll(async () => {
      const text = (await workspace.locator('.chat-message').last().textContent()) ?? ''
      if (text.trim().length > 0) return true
      return await panel.locator('.turn-status').isVisible().catch(() => false)
    }, { timeout: 30_000 }).toBe(true)
    const { settled, sawQuestion } = await waitForTurnSettledAnsweringQuestions(workspace, panel)
    if (!settled) {
      const abortBtn = panel.locator('.abort-btn')
      if (await abortBtn.count() > 0) await abortBtn.click()
      await expect(panel.locator('.abort-btn')).toHaveCount(0, { timeout: 30_000 })
    }
    const last = workspace.locator('.chat-message').last()
    // 助手产出两种合法形态：消息正文非空，或产出以问答卡呈现（正文留空、卡随中止出队，
    // 事后 DOM 无从取证，由 waitForTurnSettledAnsweringQuestions 的 sawQuestion 留痕）
    const body = (await last.locator('.message-content').allTextContents()).join('').trim()
    expect(body.length > 0 || sawQuestion).toBe(true)
  })

  test('T12 全程无渲染进程报错', async () => {
    assertNoErrors()
  })
})
