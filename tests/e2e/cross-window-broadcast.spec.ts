/**
 * 专项 E2E：跨窗口广播（settings:*-changed 推送）+ 模型发现成功路径。
 *
 * 覆盖：
 *   B1 设置窗口发起主题切换，列表窗口经 settings:theme-changed 广播即时换肤（无刷新）。
 *   B2 设置窗口保存代理快捷建议，已打开的工作台窗口经 settings:renderer-config-changed
 *      广播即时刷新空态建议（不重开窗口）。
 *   B3 供应商面板「获取模型」成功路径：内联 mock 服务 GET /v1/models 返回 m1/m2，
 *      弹窗自动拉取并复选保存后模型标签渲染并落盘 models.json。
 *   B4 设置窗口迁移工作空间成功，列表窗口经 settings:workspace-changed 广播即时刷新
 *      头部路径与小说列表（无刷新）。
 *
 * 口径说明：
 * - 设置窗口无主题切换控件（应用内 UI 切换入口在工作台 Ctrl+Shift+T/命令面板），B1 走
 *   应用自身的主题持久化入口 settings.themeSet——与 useTheme.persistThemeToMain 同一 IPC，
 *   主进程 applyThemeVariant 后向除发送方外的窗口广播 settings:theme-changed，正是被测链路。
 * - 「无刷新」以窗口探针证明：切换前在列表窗口 window 上挂标记，广播消费后标记仍在，
 *   说明页面未经历重载/导航（重载同样会得到新主题，单看属性无法区分两条路径）。
 * - B4 迁移会改变工作空间根并把 .inkmind/小说目录搬到新根，依赖磁盘夹具的 B2/B3 必须
 *   先于它执行（serial 顺序耦合，前置失败后续跳过）。
 */
import { test, expect, type Page, type Locator } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, readJson } from './helpers/workspace'
import { THEME_BG } from './helpers/theme'
import { mockAuthMap } from './helpers/mock-credentials'
import { readFactoryAgentSuggestions } from './fixtures/factory-json'
import { rmWithRetry } from '../helpers/cleanup'

test.setTimeout(180_000)

let session: ElectronSession
let settingsWin: Page
let workspace: Page | null = null
let mockServer: http.Server | null = null
let mockPort = 0
/** B4 迁移目标根（mkdtemp 产物）：closeElectronSession 只清理启动时的旧根，新根需自行回收 */
let migratedRoot: string | null = null

const novelName = '跨窗口广播测试'
const PROVIDER_ID = 'mock-discover'
const PROVIDER_NAME = '发现测试供应商'
const CUSTOM_SUGGESTION = '跨窗口广播刷新建议'
// 出厂建议文案真源 defaults/constants.json defaultAgentSuggestions['novel-general']（beforeAll 读入，不在用例里手抄副本）
let GENERAL_SUGGESTIONS: string[] = []

function startMockServer(): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>()
  const server = http.createServer((req, res) => {
    // 模型发现端点（openai 系协议）：GET {baseUrl}/models，baseUrl 已含 /v1（discoveryEndpointFor 默认分支）
    if (req.method === 'GET' && /\/v1\/models$/.test(req.url ?? '')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'm1', object: 'model' }, { id: 'm2', object: 'model' }] }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `mock: unsupported ${req.method} ${req.url}` } }))
  })
  // error 事件（如 EADDRINUSE）必须 reject，否则 Promise 永不结算、beforeAll 静默挂起
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server))
  return promise
}

/** 把指向 mock 服务的供应商夹具写入工作空间（必须在打开设置窗口前：SettingsLayout 挂载时 loadProviders） */
async function seedProviderConfig() {
  const agentDir = join(session.workspaceRoot, '.inkmind')
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: [{ id: PROVIDER_ID, name: PROVIDER_NAME, baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: 'openai-completions', models: [{ id: 'test', name: 'Mock Test' }] }],
  }, null, 2), 'utf-8')
  // 绑定种子先行：MODEL_SAVE 只在「无默认模型且无绑定」时播种默认，工作台窗口打开时即有完整绑定
  await writeFile(join(agentDir, 'model-bindings.json'), JSON.stringify({ defaultModelId: `${PROVIDER_ID}:test`, bindings: [] }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, PROVIDER_ID), null, 2), 'utf-8')
}

/** 从列表窗口打开设置单例窗口（showSettingsWindow 新建 BrowserWindow，等待 .settings-layout 挂载完成） */
async function openSettingsWindow(): Promise<Page> {
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.app-header').getByRole('button', { name: '设置' }).click()
  const win = await opened
  await expect(win.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })
  return win
}

/** 打开小说工作台窗口并确保右侧 AI 面板处于打开态（口径同 agent-suggestions.spec openWorkspace） */
async function openWorkspaceWindow(): Promise<Page> {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  const opened = session.app.waitForEvent('window')
  await card.getByRole('button', { name: '打开' }).click()
  const win = await opened
  await expect(win.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, win, { width: 2560, height: 1440 })
  if (await win.locator('.workspace-panel.open').count() === 0) {
    await win.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(win.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
  return win
}

/** 无刷新探针：广播消费前挂标记，消费后标记仍在即证明窗口未经历重载（重载会清空 window 上的自定义属性） */
async function plantProbe(page: Page): Promise<void> {
  await page.evaluate(() => { (window as unknown as Record<string, unknown>).__broadcastProbe = 'alive' })
}

async function expectProbeAlive(page: Page): Promise<void> {
  expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__broadcastProbe)).toBe('alive')
}

const listThemeAttr = () => session.page.evaluate(() => document.documentElement.getAttribute('data-theme'))
const listInkBg = () => session.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ink-bg').trim().toLowerCase())

/** 空态建议首条文案轮询断言：广播 → store.reload 为异步链路，单次读取会采样到刷新前旧集合（同 agent-suggestions 口径） */
async function expectFirstSuggestion(panel: Locator, expected: string) {
  await expect.poll(
    async () => ((await panel.locator('.chat-empty-suggestions button').first().textContent()) ?? '').trim(),
    { timeout: 15_000, intervals: [200] },
  ).toBe(expected)
}

test.beforeAll(async () => {
  mockServer = await startMockServer()
  mockPort = (mockServer.address() as AddressInfo).port
  GENERAL_SUGGESTIONS = (await readFactoryAgentSuggestions())['novel-general'].map(entry => entry.text)
  session = await launchElectronSession('cross-window-broadcast')
  await seedProviderConfig()
})

test.afterAll(async () => {
  try {
    if (session) await closeElectronSession(session)
  } finally {
    // 无论会话关闭成败都释放 mock 服务端口，避免泄漏占用殃及后续运行
    if (mockServer) {
      const { promise, resolve } = Promise.withResolvers<void>()
      mockServer.close(() => resolve())
      await promise
    }
    // 迁移后的新根不在 closeElectronSession 清理范围：自行回收，失败仅告警不掩盖用例结果
    if (migratedRoot) {
      await rmWithRetry(migratedRoot).catch(err => console.warn('[e2e] 迁移目标目录清理失败，路径泄漏待人工清理:', migratedRoot, err))
    }
  }
})

// 用例间强顺序耦合（B1 打开的设置窗口由 B2/B3/B4 复用；B4 迁移改变工作空间根必须最后执行）：
// serial 模式，前置失败后续跳过
test.describe('跨窗口广播与模型发现', () => {
  test.describe.configure({ mode: 'serial' })

  test('B1: 设置窗口切换主题，列表窗口经广播即时换肤且未刷新', async () => {
    settingsWin = await openSettingsWindow()
    await plantProbe(session.page)
    // 前置：全新会话（localStorage 已清、config 无主题偏好）列表窗口初始为浅色
    await expect.poll(listThemeAttr, { timeout: 10_000 }).toBe('light')

    // 设置窗口发起暗色切换：themeSet 即应用自身的主题持久化入口（useTheme.persistThemeToMain 同源），
    // 主进程落盘后向除发送方外的窗口广播 settings:theme-changed
    await settingsWin.evaluate(() => window.inkmind.settings.themeSet({ variant: 'dark' }))
    // 列表窗口经 settings.onThemeChanged → theme ref → applyThemeLocal：DOM 属性与设计令牌同时生效
    await expect.poll(listThemeAttr, { timeout: 15_000 }).toBe('dark')
    await expect.poll(listInkBg, { timeout: 15_000 }).toBe(THEME_BG.dark)
    await expectProbeAlive(session.page)

    // 切回浅色：同一广播链路反向验证（避免把「单向写死暗色」误判为通过）
    await settingsWin.evaluate(() => window.inkmind.settings.themeSet({ variant: 'light' }))
    await expect.poll(listThemeAttr, { timeout: 15_000 }).toBe('light')
    await expect.poll(listInkBg, { timeout: 15_000 }).toBe(THEME_BG.light)
    await expectProbeAlive(session.page)
  })

  test('B2: 设置窗口保存代理建议，已打开的工作台空态建议经广播即时刷新', async () => {
    await createNovelViaUI(session.page, novelName)
    workspace = await openWorkspaceWindow()
    const panel = workspace.locator('.workspace-panel.open')
    // 前置：默认通用代理空态展示出厂建议（store 经 IPC 异步加载，轮询避免首帧采样到旧值）
    await expectFirstSuggestion(panel, GENERAL_SUGGESTIONS[0])

    // 设置窗口「代理快捷建议」面板默认即通用代理（activeAgent 初始 novelGeneralId）：
    // 改首条文案并保存（保存交互口径同 agent-suggestions A3）
    await settingsWin.locator('.settings-nav-item').filter({ hasText: '代理快捷建议' }).click()
    const suggestionsPanel = settingsWin.locator('.suggestions-panel')
    await expect(suggestionsPanel).toBeVisible({ timeout: 10_000 })
    await expect(suggestionsPanel.locator('.action-item')).toHaveCount(GENERAL_SUGGESTIONS.length, { timeout: 10_000 })
    await expect(suggestionsPanel.locator('.action-item').first().locator('textarea')).toHaveValue(GENERAL_SUGGESTIONS[0])
    await suggestionsPanel.locator('.action-item').first().locator('textarea').fill(CUSTOM_SUGGESTION)
    await suggestionsPanel.getByRole('button', { name: '保存' }).click()
    await expect(settingsWin.locator('.n-message').filter({ hasText: '代理快捷建议已保存' })).toBeVisible({ timeout: 10_000 })

    // 工作台窗口经 onRendererConfigChanged(kind=agentSuggestions) → agentSuggestionsStore.reload：
    // 空态建议就地刷新（选择该观察点因其最轻且确定——无需绑定文件/打开悬浮窗，面板空态直接消费 store）
    await expectFirstSuggestion(panel, CUSTOM_SUGGESTION)

    // 保存已落盘（读盘断言口径同 agent-suggestions A3）
    const persisted = await readJson<Record<string, Array<{ id: string; text: string }>>>(
      join(session.workspaceRoot, '.inkmind', 'agent-suggestions.json'),
    )
    expect(persisted['novel-general'][0]).toMatchObject({ text: CUSTOM_SUGGESTION })
  })

  test('B3: 供应商面板获取模型成功，m1/m2 勾选保存为模型标签落盘', async () => {
    await settingsWin.locator('.settings-nav-item').filter({ hasText: '供应商配置' }).click()
    const card = settingsWin.locator('.provider-card').filter({ hasText: PROVIDER_NAME })
    await expect(card).toBeVisible({ timeout: 10_000 })

    const dialog = settingsWin.getByRole('dialog', { name: '获取模型' })

    // 第一轮获取：弹窗打开即自动拉取，m1/m2 进入复选清单，选 m1 保存
    await card.getByRole('button', { name: '获取模型' }).click()
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    const m1Row = dialog.locator('.fetch-item').filter({ hasText: 'm1' })
    const m2Row = dialog.locator('.fetch-item').filter({ hasText: 'm2' })
    await expect(m1Row).toBeVisible({ timeout: 15_000 })
    await expect(m2Row).toBeVisible({ timeout: 5_000 })
    await m1Row.click()
    await dialog.getByRole('button', { name: '保存 1 个模型' }).click()
    // 保存路径要校验实时生态目录（MODEL_SAVE + BINDING_SAVE 各过一次就绪门，每个窗口 6s）：
    // 上游刷新未落地时单次保存可达十余秒，10s 默认预算会假红；这里按契约给足余量
    await expect(dialog).toBeHidden({ timeout: 30_000 })
    await expect(card.locator('.model-tag').filter({ hasText: 'm1' })).toBeVisible({ timeout: 10_000 })

    // 第二轮：重开获取模型弹窗，m1 已添加置灰，勾选 m2 保存
    await card.getByRole('button', { name: '获取模型' }).click()
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(dialog.locator('.fetch-item').filter({ hasText: 'm2' })).toBeVisible({ timeout: 15_000 })
    await dialog.locator('.fetch-item').filter({ hasText: 'm2' }).click()
    await dialog.getByRole('button', { name: '保存 1 个模型' }).click()
    await expect(dialog).toBeHidden({ timeout: 30_000 })
    await expect(card.locator('.model-tag').filter({ hasText: 'm2' })).toBeVisible({ timeout: 10_000 })
    // 卡片计数 = 夹具种子 test + 获取添加 m1/m2
    await expect(card.locator('.card-models-label')).toHaveText('模型（3）')

    // 落盘：MODEL_SAVE 合并语义为「既有在前、追加在后」，磁盘条目 id 为裸 label（口径同 model-chat-ui）
    await expect.poll(async () => {
      const data = await readJson<{ providers: Array<{ id: string; models?: Array<{ id: string }> }> }>(
        join(session.workspaceRoot, '.inkmind', 'models.json'),
      )
      return (data.providers.find(p => p.id === PROVIDER_ID)?.models ?? []).map(m => m.id)
    }, { timeout: 10_000 }).toEqual(['test', 'm1', 'm2'])
  })

  test('B4: 工作空间迁移成功，列表窗口头部路径经广播即时更新且未刷新', async () => {
    // 迁移主进程侧会等待全部小说窗口关闭：先显式关闭工作台窗口，避免 beforeunload 分支引入不确定性
    if (workspace) {
      await workspace.close()
      workspace = null
    }
    migratedRoot = await mkdtemp(join(tmpdir(), 'inkmind-migrated-'))
    const target = migratedRoot

    // mock 系统目录选择器返回新目录（口径同 smoke.spec：保存原始实现，finally 恢复防桩泄漏）
    await session.app.evaluate(({ dialog }, migrateTarget) => {
      ;(dialog as unknown as Record<string, unknown>).__originalShowOpenDialog = dialog.showOpenDialog
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [migrateTarget] })
    }, target)
    try {
      await settingsWin.locator('.settings-nav-item').filter({ hasText: '作品存放目录' }).click()
      const panel = settingsWin.locator('.workspace-panel')
      await expect(panel).toBeVisible({ timeout: 10_000 })
      await expect(panel.locator('.workspace-path')).toHaveText(session.workspaceRoot, { timeout: 10_000 })

      await panel.getByRole('button', { name: '选择目录' }).click()
      // 选中目录 ≠ 当前目录：迁移警示出现，「保存并迁移」解除禁用
      await expect(panel.locator('.n-alert')).toBeVisible({ timeout: 10_000 })

      await plantProbe(session.page)
      await panel.getByRole('button', { name: '保存并迁移' }).click()
      await settingsWin.getByRole('button', { name: '确认迁移' }).click()
      await expect(panel.locator('.workspace-message.success')).toHaveText('工作空间迁移完成。', { timeout: 30_000 })
    } finally {
      await session.app.evaluate(({ dialog }) => {
        const d = dialog as unknown as Record<string, unknown>
        const original = d.__originalShowOpenDialog
        if (original) {
          dialog.showOpenDialog = original as typeof dialog.showOpenDialog
          delete d.__originalShowOpenDialog
        }
      })
    }

    // 列表窗口经 onWorkspaceChanged → refreshWorkspace：头部路径与小说列表就地刷新，探针证明未经历重载
    const headerPath = session.page.locator('.app-header [data-testid="workspace-path"]')
    await expect(headerPath).toHaveAttribute('title', target, { timeout: 30_000 })
    await expectProbeAlive(session.page)
    await expect(session.page.locator('.novel-card').filter({ hasText: novelName })).toBeVisible({ timeout: 10_000 })
    // .inkmind 随迁移整体搬到新根（B3 落盘的 models.json 在新根可读，证明迁移搬移完整）
    await expect.poll(() => existsSync(join(target, '.inkmind', 'models.json')), { timeout: 10_000 }).toBe(true)
  })
})
