/**
 * 用量统计面板端到端回归：设置页「用量统计」仪表盘的维度分段、展示名解析与 CSV 导出。
 *
 * 回归背景一：UsagePanel.buildQuery 曾把 groupBy ref 的 .value（Vue reactive proxy 数组）
 * 原样传入 IPC，contextBridge structured clone 抛 DataCloneError，面板挂载即报错。
 * 回归背景二：统计字段曾含 cacheWrite/reasoning——openai-completions 线协议无 cacheWrite 源、
 * reasoning 被 pi-ai 折进 output，两列恒零无统计意义；现仅保留请求数/输入/输出/缓存读取
 * （缓存读取仅在区间内存在非零值时出现）。
 * 回归背景三：按供应商/按模型等维度曾直接展示内部 id；现主进程解析 models.json/应用配置
 *  novels 段/常量标签注入展示名。
 *
 * 覆盖链路：
 * 1. 种子台账记录（userData/usage/usage-<YYYY-MM>.jsonl）+ models.json/应用配置 novels 段名称源；
 * 2. 面板挂载自动查询：指标卡聚合种子值，缓存读取卡随非零值出现；
 * 3. 七个维度分段各自独立成表，展示名为中文标签/供应商名/模型名/小说名/代理名；
 * 4. 不可统计字段（缓存写入/推理）在面板零出现；
 * 5. 导出功能已移除：面板不存在导出按钮；
 * 6. 只读统计表不随 hover 变色（行/单元格悬停零变化：悬停态只属于可交互元素）。
 */
import { test, expect, type Locator } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, navigateTo, type ElectronSession } from './helpers/electron-session'
import { readFactoryJson } from './fixtures/factory-json'

let session: ElectronSession

// 种子记录时间戳取会话启动时刻：默认查询范围为近 30 天（UsagePanel range 初值），必然落在范围内
const RECORD_AT = Date.now()
const seedDate = new Date(RECORD_AT)
// usage-ledger 按 UTC 月分桶文件名、按 ISO 日聚合分组键，两侧口径在此对齐
const MONTH = `${seedDate.getUTCFullYear()}-${String(seedDate.getUTCMonth() + 1).padStart(2, '0')}`
const ISO_DAY = seedDate.toISOString().slice(0, 10)

const PROVIDER_ID = 'e2e-provider'
const PROVIDER_NAME = '用量测试供应商'
const MODEL_ID = 'e2e-model'
const MODEL_NAME = '用量测试模型'
const NOVEL_ID = 'e2e-novel'
const NOVEL_NAME = '用量测试小说'

test.beforeAll(async () => {
  session = await launchElectronSession('usage-panel')
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  // 名称源：供应商/模型展示名（主进程 resolveLabels 读 models.json）
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: PROVIDER_ID, name: PROVIDER_NAME, baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', models: [{ id: MODEL_ID, name: MODEL_NAME }] }],
  }, null, 2), 'utf8')
  // 名称源：小说展示名（resolveLabels 经 listNovels 读应用配置 config.json 的 novels 段）；
  // 读-改-写保留会话既有字段（workspaceRoot/uiPreferences），记录 path 指向真实存在的目录
  const configPath = session.configFile
  const config = JSON.parse(await readFile(configPath, 'utf8')) as { novels?: unknown[] } & Record<string, unknown>
  // 书号解耦后目录名 = 记录 id（assertNovelPath 校验 basename(candidate) === id），
  // 展示名独立存记录且可改——目录用 ID、展示名用 NOVEL_NAME，两者分离
  config.novels = [{
    id: NOVEL_ID,
    name: NOVEL_NAME,
    path: join(session.workspaceRoot, NOVEL_ID),
    createdAt: new Date().toISOString(),
    lastOpenedAt: null,
    chapterCount: 0,
  }]
  await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8')
  // listNovels 过滤目录不存在的记录：名称源生效需小说目录真实存在
  await mkdir(join(session.workspaceRoot, NOVEL_ID), { recursive: true })
  // 用量台账位于 userData/usage（--user-data-dir 即会话 configDir）：查询时 readAll 现读盘，
  // 种子写入必须在面板挂载前完成
  const ledgerDir = join(session.configDir, 'usage')
  await mkdir(ledgerDir, { recursive: true })
  const record = {
    id: 'e2e-usage-seed',
    at: RECORD_AT,
    feature: 'chat',
    agentId: 'novel-general',
    parentAgentId: null,
    delegatedByAgentId: null,
    novelId: NOVEL_ID,
    workspaceId: session.workspaceRoot,
    sessionId: 'e2e-usage-session',
    taskId: null,
    provider: PROVIDER_ID,
    model: MODEL_ID,
    usage: { input: 100, output: 50, cacheRead: 10 },
    source: 'provider',
  }
  await writeFile(join(ledgerDir, `usage-${MONTH}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8')
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

/** 列表窗口 hash 路由进设置页并切到「用量统计」面板（往返 '#/' 保证 UsagePanel 重新挂载） */
async function openUsagePanel() {
  await navigateTo(session.page, '#/')
  await navigateTo(session.page, '#/settings')
  await expect(session.page.locator('.settings-layout')).toBeVisible()
  await session.page.locator('.settings-nav-item').filter({ hasText: '用量统计' }).click()
  const panel = session.page.locator('.usage-panel')
  await expect(panel).toBeVisible()
  return panel
}

async function switchDimension(panel: Locator, label: string) {
  await panel.locator('.usage-dim-tab').filter({ hasText: label }).click()
}

test('面板挂载即聚合：指标卡与按日维度展示种子值', async () => {
  const panel = await openUsagePanel()
  // 回归钉一：proxy 跨桥失败时此处渲染「用量查询失败」alert（DataCloneError 文案进 alert 正文）
  await expect(panel.locator('.n-alert')).toHaveCount(0)
  // 指标卡：请求数/输入/输出恒显，缓存读取因种子含 cacheRead=10 而出现
  await expect(panel.locator('.usage-card')).toHaveCount(4, { timeout: 15_000 })
  await expect(panel.locator('.usage-card').nth(0).locator('.usage-card-value')).toHaveText('1')
  await expect(panel.locator('.usage-card').nth(1).locator('.usage-card-value')).toHaveText('100')
  await expect(panel.locator('.usage-card').nth(2).locator('.usage-card-value')).toHaveText('50')
  await expect(panel.locator('.usage-card').nth(3).locator('.usage-card-value')).toHaveText('10')
  // 默认按日维度：行标签为 ISO 日
  await expect(panel.locator('.n-data-table tbody tr').first()).toContainText(ISO_DAY, { timeout: 15_000 })
  // 回归钉二：不可统计字段在面板零出现
  await expect(panel.getByText('缓存写入')).toHaveCount(0)
  await expect(panel.getByText('推理', { exact: true })).toHaveCount(0)
  // 回归钉三：导出功能已整体移除，工具条仅余查询按钮
  await expect(panel.getByRole('button', { name: '导出 CSV' })).toHaveCount(0)
  await expect(panel.locator('.usage-toolbar-actions').getByRole('button')).toHaveCount(1)
})

test('七个维度分段独立成表且展示名解析为中文标签与配置名字', async () => {
  const panel = await openUsagePanel()
  const factory = await readFactoryJson<{ agents: { labels: Record<string, string> }; usage: { ui: { features: Record<string, string> } } }>('constants.json')
  const firstRow = () => panel.locator('.n-data-table tbody tr').first()

  await switchDimension(panel, '按功能')
  await expect(firstRow()).toContainText(factory.usage.ui.features.chat, { timeout: 15_000 })

  await switchDimension(panel, '按供应商')
  // 回归钉三：供应商维度显示 models.json 名字而非内部 id
  await expect(firstRow()).toContainText(PROVIDER_NAME, { timeout: 15_000 })
  await expect(firstRow()).not.toContainText(PROVIDER_ID)

  await switchDimension(panel, '按模型')
  await expect(firstRow()).toContainText(MODEL_NAME, { timeout: 15_000 })
  await expect(firstRow()).not.toContainText(MODEL_ID)

  await switchDimension(panel, '按小说')
  await expect(firstRow()).toContainText(NOVEL_NAME, { timeout: 15_000 })
  await expect(firstRow()).not.toContainText(NOVEL_ID)

  await switchDimension(panel, '按代理')
  await expect(firstRow()).toContainText(factory.agents.labels['novel-general'], { timeout: 15_000 })

  await switchDimension(panel, '按月')
  await expect(firstRow()).toContainText(MONTH, { timeout: 15_000 })
})

test('只读统计表：行/单元格不随 hover 变色', async () => {
  const panel = await openUsagePanel()
  const cell = panel.locator('.n-data-table tbody tr').first().locator('td').first()
  await expect(cell).toBeVisible({ timeout: 15_000 })
  // 前序鼠标可能仍停在表上：测 before 前归位并等过渡回原，保证 before/after 口径干净
  await session.page.mouse.move(0, 0)
  await session.page.waitForTimeout(200)
  const before = await cell.evaluate(el => getComputedStyle(el).backgroundColor)
  await cell.hover()
  await session.page.waitForTimeout(200)
  const after = await cell.evaluate(el => getComputedStyle(el).backgroundColor)
  await session.page.mouse.move(0, 0)
  // 只读统计表：悬停零变化（row hover 高亮会给出「行可点」的假暗示，且 naive 默认悬停色为冷灰）
  expect(after, '只读统计表 hover 不应改变单元格底色').toBe(before)
})

