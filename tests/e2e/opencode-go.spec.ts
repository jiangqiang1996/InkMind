/**
 * OpenCode Go 兼容 provider E2E：真实 Electron + 真实模型对话全链路。
 *
 * 覆盖「绑定 → 会话流式回复 → 用量台账归属 → 无渲染报错」。模型地址、协议、附加头与
 * 可选凭据统一由 INKMIND_TEST_LLM_* 环境档位注入，本用例不硬编码上游模型或请求头。
 */
import { _electron as electron, test, expect, type ElectronApplication, type Page, type Locator } from '@playwright/test'
import { readFileSync, writeFileSync, copyFileSync, rmSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { probeRealModel, resolveRealModelTarget, seedRealModelProvider, writeRealModelBindings, type RealModelTarget } from '../helpers/model-preflight'
import { rmWithRetry } from '../helpers/cleanup'
import { encryptTestSecret } from './helpers/mock-credentials'
import { e2eResultsRoot } from './helpers/electron-session'

const configDir = join(homedir(), '.inkmind')
const configFile = join(configDir, 'config.json')

const uiErrors: string[] = []
let app: ElectronApplication
let page: Page
let workspace: Page
let workspaceRoot: string
let backupFile: string
let hadOriginalConfig = false
/** 环境注入的真实 provider 目标；未配置时整组跳过。 */
let realModel: RealModelTarget | null = null

/** 轮询等待一轮对话收敛：发送按钮恢复（含错误态）即视为结束 */
async function waitForTurnSettled(target: Page, panel: Locator, timeoutMs = 180_000) {
  await expect(target.locator('.abort-btn')).toBeVisible({ timeout: 15_000 }).catch(() => undefined)
  await expect.poll(async () => {
    const hint = target.locator('.chat-message').last().locator('.error-hint')
    if (await hint.count()) {
      console.log('[turn-error]', ((await hint.first().textContent()) ?? '').trim())
      return 'settled'
    }
    return (await panel.locator('.abort-btn').count()) === 0 ? 'settled' : 'running'
  }, { timeout: timeoutMs, intervals: [2_000] }).toBe('settled')
}

/** 播种 provider 绑定、供应商条目与可选凭据；免密 provider 不写 auth.json。 */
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

async function launchWorkspace(name: string) {
  mkdirSync(configDir, { recursive: true })
  backupFile = join(configDir, `e2e-opencode-provider-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bak`)
  hadOriginalConfig = existsSync(configFile)
  if (hadOriginalConfig) copyFileSync(configFile, backupFile)
  workspaceRoot = await mkdtemp(join(tmpdir(), 'e2e-opencode-provider-'))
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
  await seedModelConfig(workspaceRoot)

  await expect(page.locator('.novel-list-view')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: '新建小说' }).first().click()
  const dialog = page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
  await expect(dialog).toBeVisible()
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(name)
  await dialog.getByRole('button', { name: /创建/ }).click()
  await expect(dialog).toBeHidden({ timeout: 10_000 })
  const card = page.locator('.novel-card').filter({ hasText: name })
  await expect(card).toBeVisible({ timeout: 10_000 })
  const opened = app.waitForEvent('window')
  await card.click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })

  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
  await workspace.waitForFunction(
    () => document.querySelector('.agent-select')?.textContent?.includes('通用代理'),
    { timeout: 20_000 },
  )
}

async function teardownWorkspace() {
  try { if (app) await app.close() } catch { /* ignore */ }
  try {
    if (backupFile && existsSync(backupFile)) {
      writeFileSync(configFile, readFileSync(backupFile))
      rmSync(backupFile, { force: true })
    } else if (!hadOriginalConfig) {
      rmSync(configFile, { force: true })
    }
  } catch (e) {
    console.warn('[teardown] 恢复 config.json 失败:', e instanceof Error ? e.message : e)
  }
  try {
    await rmWithRetry(workspaceRoot)
  } catch (e) {
    console.warn('[teardown] 清理工作区失败:', e instanceof Error ? e.message : e)
  }
}

test.describe.configure({ mode: 'serial', timeout: 240_000 })
// 文件级预检：环境注入的 provider 目标；未配置时整组跳过。
test.beforeAll(async () => {
  realModel = await resolveRealModelTarget()
  console.log(`[provider] 真实模型：${realModel?.modelId || '(未配置)'}`)
  test.skip(!realModel, '未注入 provider 模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')
  await launchWorkspace('OpenCode Go provider 验证')
})
// 逐用例预检：全量套件跨时较长，中途限流/下线按环境问题跳过。
test.beforeEach(async () => {
  const probe = await probeRealModel()
  test.skip(!probe.ready, probe.reason)
})
test.afterAll(teardownWorkspace)

test('T0 模型目标注记', async () => {
  test.info().annotations.push({
    type: 'opencode-provider',
    description: `provider 目录选模：${realModel?.bindingModelId ?? ''}`,
  })
  expect(realModel?.modelId).not.toBe('')
})

test('T1 provider 真实对话：绑定播种 + 环境注入请求配置 → 非空回复', async () => {
  const panel = workspace.locator('.workspace-panel.open')
  await panel.locator('.chat-textarea textarea').fill('请只回复一个字：好')
  await panel.locator('.send-btn').click()
  await waitForTurnSettled(workspace, panel)
  const last = workspace.locator('.chat-message').last()
  await expect(last.locator('.error-hint')).toHaveCount(0)
  const content = (await last.locator('.message-content').allTextContents()).join('').trim()
  expect(content.length).toBeGreaterThan(0)
  await expect(panel.locator('.context-usage')).toBeVisible({ timeout: 10_000 })
  mkdirSync(join(e2eResultsRoot, 'opencode-provider-real'), { recursive: true })
  await workspace.screenshot({ path: join(e2eResultsRoot, 'opencode-provider-real', '真实模型回复.png') })
})

test('T2 用量台账：本轮 token 落盘且供应商/模型归属正确', async () => {
  const turnStart = Date.now() - 10 * 60_000
  const providerId = realModel!.bindingModelId.split(':')[0]
  await expect.poll(() => {
    const names = readdirSync(join(configDir, 'usage')).filter(n => /^usage-\d{4}-\d{2}\.jsonl$/.test(n))
    for (const name of names) {
      for (const line of readFileSync(join(configDir, 'usage', name), 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        const r = JSON.parse(line) as { at: number; feature: string; provider: string; model: string; usage: { input: number; output: number } }
        if (r.at >= turnStart && r.feature === 'chat' && r.provider === providerId &&
          r.model === realModel!.modelId && (r.usage.input > 0 || r.usage.output > 0)) return true
      }
    }
    return false
  }, { timeout: 30_000, intervals: [2_000] }).toBe(true)
})

test('T3 全程无渲染进程报错', async () => {
  const meaningful = uiErrors.filter(e => !/source map|Sourcemap|DevTools|favicon/i.test(e))
  if (meaningful.length) console.log('[UI-ERRORS]', JSON.stringify(meaningful, null, 1))
  expect(meaningful).toEqual([])
})
