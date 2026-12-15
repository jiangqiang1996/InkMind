/**
 * 真实 Electron + 真实模型 E2E：世界观生成全流程（UI 层报错复现）。
 *
 * 复现用户场景：应用内新建小说 → 打开工作区 → 右侧 AI 面板选世界观代理 →
 * 对话生成世界观 → 观察渲染进程 console.error / pageerror / 应用报错弹窗。
 * 模型走环境注入的 provider 目标，provider 不可达时整组跳过。
 */
import { existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { _electron as electron, test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { probeRealModel, resolveRealModelTarget, seedRealModelProvider, isRateLimitErrorText, writeRealModelBindings, type RealModelTarget } from '../helpers/model-preflight'
import { rmWithRetry } from '../helpers/cleanup'
import { factoryToolBindingsWith } from './fixtures/factory-json'
import { novelDir as resolveNovelDir } from './helpers/workspace'
import { encryptTestSecret } from './helpers/mock-credentials'

/** 环境注入的 provider 目标；未配置时整组跳过。 */
let realModel: RealModelTarget | null = null

// 会话独 userData 目录：避免共享 ~/.inkmind 被并发/孤儿实例污染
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

test.describe('真实模型 UI 全流程：世界观生成', () => {
  test.beforeAll(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'e2e-wv-userdata-'))
    configFile = join(configDir, 'config.json')
    workspaceRoot = await mkdtemp(join(tmpdir(), 'e2e-wv-'))
    writeFileSync(configFile, JSON.stringify({ workspaceRoot, novels: [], uiPreferences: {} }), 'utf-8')

    app = await electron.launch({
      args: [join(process.cwd(), 'out/main/index.js'), `--user-data-dir=${configDir}`],
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'test' },
    })
    page = await app.firstWindow()
    const audit = (target: Page) => {
      target.on('console', m => { if (m.type() === 'error') uiErrors.push(`console.error: ${m.text()}`) })
      target.on('pageerror', e => uiErrors.push(`pageerror: ${e.message}`))
    }
    audit(page)
    app.on('window', audit)
    await page.evaluate(() => localStorage.clear()).catch(() => undefined)
  })

  test.afterAll(async () => {
    try { await app.close() } catch { /* ignore */ }
    // Windows 句柄可能未释放：使用带重试的清理
    await rmWithRetry(configDir)
    await rmWithRetry(workspaceRoot)
  })

  test('F1-F4: 新建小说 → 配置 → 世界观代理生成 → 无 UI 报错（全流程单测试）', async () => {
    test.setTimeout(420_000)

    // ── F1: 新建小说并打开工作区 ──
    await expect(page.locator('.novel-list-view')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '新建小说' }).first().click()
    const dialog = page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
    await expect(dialog).toBeVisible()
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill('世界观测试小说')
    await dialog.getByRole('button', { name: /创建/ }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    const card = page.locator('.novel-card').filter({ hasText: '世界观测试小说' })
    await expect(card).toBeVisible({ timeout: 10_000 })
    const opened = app.waitForEvent('window')
    await card.click()
    page = await opened
    await expect(page.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })

    // ── F2: 写入绑定/权限配置 ──
    const agentDir = join(workspaceRoot, '.inkmind')
    await mkdir(join(agentDir, 'agents'), { recursive: true })
    // 工具绑定夹具以仓库 defaults/ 全量绑定表为基底仅覆盖 worldview 条目（新架构：工作空间 agents/ 全量文件
    // 即运行时真源，启动已完成出厂种子，夹具写入 = 直接覆盖种子副本；全量文件不再与出厂合并）
    // 真实模型夹具：绑定、供应商条目与可选加密凭据。
    if (realModel) {
      await writeRealModelBindings(agentDir, realModel)
      await seedRealModelProvider(agentDir, realModel, plain => encryptTestSecret(app, plain))
    }
    await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify(
      await factoryToolBindingsWith({ worldview: ['read', 'write'] }), null, 2), 'utf-8')

    // ── F3: 打开 AI 面板 → 切世界观代理 → 生成 ──
    const toggle = page.getByRole('button', { name: 'AI 助手' })
    if (await page.locator('.workspace-panel.open').count() === 0) await toggle.click()
    await expect(page.locator('.workspace-panel.open')).toBeVisible()

    await page.locator('.workspace-panel .agent-select').click()
    await page.locator('.n-base-select-option').filter({ hasText: '世界观设计代理' }).first().click()
    // 等待代理切换生效：下拉选中值可见（可观察状态，替代固定延时）
    await expect(page.locator('.workspace-panel .agent-select')).toContainText('世界观设计代理', { timeout: 5_000 })

    // 作用域钉到工作台面板：浮窗 dock 同构 .chat-textarea/.send-btn，page 级首匹配会误中 dock
    const panel = page.locator('.workspace-panel.open')
    await panel.locator('.chat-textarea textarea').fill('请生成基础世界观设定，使用 write 工具写入 设计/世界观/核心设定.md，包含力量体系与地理格局。')
    await panel.locator('.send-btn').click()
    // 发送受理双通道门禁：进入流式（中止钮可见）或快速收口报错（error-hint 可见）皆算链路生效；
    // 单等中止钮出现会把「秒级收口的失败回合」误判为发送链路失效（对话已收口，中止钮始终未出现）
    const entered = await Promise.race([
      panel.locator('.abort-btn').waitFor({ state: 'visible', timeout: 15_000 }).then(() => 'streaming' as const),
      panel.locator('.chat-message').last().locator('.error-hint').waitFor({ state: 'visible', timeout: 15_000 }).then(() => 'errored' as const),
    ]).catch(() => null)
    if (entered === null) throw new Error('发送后既未进入流式也未出现错误提示：发送链路失效')

    await expect.poll(async () => {
      if (await panel.locator('.chat-message').last().locator('.error-hint').count()) return 'settled'
      return (await panel.locator('.abort-btn').count()) === 0 ? 'settled' : 'running'
    }, { timeout: 360_000, intervals: [3000] }).toBe('settled')

    const errorHint = page.locator('.chat-message').last().locator('.error-hint')
    if (await errorHint.count()) console.log('[F3-ERROR]', await errorHint.first().textContent())
    // 限流按环境跳过（免费额度速率上限，整组运行途中命中是常态）；其余错误照常判失败
    const errorText = (await errorHint.count()) ? ((await errorHint.first().textContent()) ?? '') : ''
    test.skip(Boolean(errorText) && isRateLimitErrorText(errorText), `真实模型回合被限流（${errorText.slice(0, 160)}）`)
    expect(await errorHint.count()).toBe(0)

    // 落盘契约：文件真实生成。真实模型偶发只回文本不调工具（既不报错也不写盘），
    // 按 real-missing-dirs.spec.ts 同款口径同会话追问，逐轮直到落盘（最多 3 轮），仍不落盘即判失败
    const target = join(resolveNovelDir({ workspaceRoot, configFile }, '世界观测试小说'), '设计', '世界观', '核心设定.md')
    const fileWritten = () => existsSync(target)
    for (let round = 0; round < 3 && !fileWritten(); round++) {
      await panel.locator('.chat-textarea textarea').fill('上一轮你没有调用写入工具。请立即调用 write 工具，把 设计/世界观/核心设定.md 写入力量体系与地理格局两节内容。只回复两个字：收到')
      await panel.locator('.send-btn').click()
      await expect.poll(async () => {
        if (await panel.locator('.chat-message').last().locator('.error-hint').count()) return 'settled'
        return (await panel.locator('.abort-btn').count()) === 0 ? 'settled' : 'running'
      }, { timeout: 360_000, intervals: [3000] }).toBe('settled')
      expect(await panel.locator('.chat-message').last().locator('.error-hint').count()).toBe(0)
    }
    expect(fileWritten()).toBe(true)

    // ── F4: 全程无渲染进程报错 ──
    const meaningful = uiErrors.filter(e => !/source map|Sourcemap|DevTools|favicon/i.test(e))
    if (meaningful.length) console.log('[UI-ERRORS]', JSON.stringify(meaningful, null, 1))
    expect(meaningful).toEqual([])
  })
})