/**
 * AI 视觉走查探针 — 全状态证据采集（非业务测试）
 *
 * 目标：按固定遍历序把应用可达 UI 状态逐一采集为三件证据
 * （screenshot.png / aria.yaml / console.jsonl）落到
 * test-results/ai-walkthrough/<序号>-<slug>/，并汇总 index.json 供后续
 * AI 视觉审查通道消费。这是探针自检，不是行为断言：
 * - 默认（无 INKMIND_WALKTHROUGH=1）整体 skip，全套件行为零变化；
 * - 单个状态进不去只记「不可达」继续走，不 fail；
 * - 唯一断言 = index.json 成功写出且 ≥8 个可达状态（探针自证有效）。
 *
 * console 归属：页面级监听在会话建立时挂一次（含后续新窗口），事件按发生时
 * 的当前采集点切分入 console.jsonl；两个采集点之间产生的事件归入下一个点。
 */
import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, seedOutlineFile, novelDir } from './helpers/workspace'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readFactoryJson } from './fixtures/factory-json'

const ENABLED = process.env.INKMIND_WALKTHROUGH === '1'
test.skip(!ENABLED, 'AI 视觉走查探针默认关闭（set INKMIND_WALKTHROUGH=1 启用）')

test.describe.configure({ mode: 'serial' })

const EVIDENCE_DIR = join(e2eResultsRoot, 'ai-walkthrough')
const NOVEL = 'AI走查探针小说'

// ── 采集点登记 ────────────────────────────────────────────────────────────

interface ConsoleRecord {
  ts: string
  type: 'error' | 'warning' | 'pageerror'
  text: string
  url: string
  capture: string | null
}

interface IndexEntry {
  seq: number
  slug: string
  screenshot: string
  aria: string
  consoleCount: number
  reachable: boolean
  note: string
}

const consoleRecords: ConsoleRecord[] = []
const indexEntries: IndexEntry[] = []
let seqCounter = 0
let consoleMark = 0
let currentSlug: string | null = null

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message.split('\n')[0] : String(e)
}

/** 给会话所有窗口（含后续新建）挂 console/pageerror 探针监听 */
function attachConsoleProbe(session: ElectronSession): void {
  const attach = (target: Page) => {
    target.on('console', message => {
      const type = message.type()
      if (type !== 'error' && type !== 'warning') return
      consoleRecords.push({ ts: new Date().toISOString(), type, text: message.text(), url: target.url(), capture: currentSlug })
    })
    target.on('pageerror', error => {
      consoleRecords.push({ ts: new Date().toISOString(), type: 'pageerror', text: `${error.message}\n${error.stack ?? '(无堆栈)'}`, url: target.url(), capture: currentSlug })
    })
  }
  attach(session.page)
  session.app.on('window', attach)
}

/** 等待布局稳定（连续两帧滚动尺寸不变），与 ui-audit 同口径 */
async function waitForSettle(page: Page): Promise<void> {
  await page.waitForFunction(() => new Promise<boolean>(resolve => {
    const snap = () => `${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}x${window.innerWidth}x${window.innerHeight}`
    let prev = snap()
    let stable = 0
    const tick = () => {
      const cur = snap()
      if (cur === prev) stable++
      else { stable = 0; prev = cur }
      if (stable >= 2) { resolve(true); return }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), undefined, { timeout: 3_000 }).catch(() => undefined)
}

/**
 * 一个采集点 = 一次状态进入 + 三件证据落盘。
 * fn 负责导航/交互并返回要截取的页面；任何异常都收敛为「不可达」记录，不中断遍历。
 */
async function walk(slugRaw: string, fn: () => Promise<Page>): Promise<void> {
  const slug = slugRaw.replace(/\s+/g, '-') // 目录名安全化：设置页 tab 名含空格
  seqCounter += 1
  const seq = seqCounter
  const dirName = `${String(seq).padStart(2, '0')}-${slug}`
  const dir = join(EVIDENCE_DIR, dirName)
  currentSlug = slug
  let reachable = true
  let note = ''
  let screenshot = ''
  let aria = ''
  try {
    const page = await fn()
    await waitForSettle(page)
    await mkdir(dir, { recursive: true })
    await page.screenshot({ path: join(dir, 'screenshot.png') })
    const ariaYaml = await page.locator('body').ariaSnapshot()
    await writeFile(join(dir, 'aria.yaml'), ariaYaml, 'utf-8')
    screenshot = `${dirName}/screenshot.png`
    aria = `${dirName}/aria.yaml`
  } catch (e) {
    reachable = false
    note = `不可达：${errMsg(e)}`.slice(0, 400)
  }
  const own = consoleRecords.slice(consoleMark)
  consoleMark = consoleRecords.length
  // 三件证据契约：console.jsonl 恒写出（空文件 = 该状态期间无 console 异常），
  // 消费端无需区分「无异常」与「探针漏采」
  await mkdir(dir, { recursive: true }).catch(() => undefined)
  await writeFile(join(dir, 'console.jsonl'), own.length > 0 ? own.map(r => JSON.stringify(r)).join('\n') + '\n' : '', 'utf-8').catch(() => undefined)
  indexEntries.push({ seq, slug, screenshot, aria, consoleCount: own.length, reachable, note })
  console.log(`[walkthrough] ${dirName} → ${reachable ? 'OK' : note}`)
  currentSlug = null
}

async function writeIndex(): Promise<void> {
  await mkdir(EVIDENCE_DIR, { recursive: true })
  await writeFile(join(EVIDENCE_DIR, 'index.json'), JSON.stringify(indexEntries, null, 2), 'utf-8')
}

/** close 前清空 helper 自采的 consoleErrors：探针已按采集点归属自采（含 warning），
 *  不能让 closeElectronSession 因「有 console 错误」抛错把探针判 fail */
async function closeProbeSession(session: ElectronSession | undefined): Promise<void> {
  if (!session) return
  session.consoleErrors.length = 0
  await closeElectronSession(session).catch(e => console.warn('[walkthrough] 会话关闭告警:', errMsg(e)))
}

// ── 遍历主流程 ────────────────────────────────────────────────────────────

let welcomeSession: ElectronSession | undefined
let session: ElectronSession | undefined
let workspace: Page | undefined
let settingsPage: Page | undefined

test('W1: 欢迎页（first-boot 独立会话）', async () => {
  test.setTimeout(180_000)
  await rm(EVIDENCE_DIR, { recursive: true, force: true })
  await mkdir(EVIDENCE_DIR, { recursive: true })
  try {
    welcomeSession = await launchElectronSession('ai-walkthrough-welcome', { workspaceRoot: null })
  } catch (e) {
    seqCounter += 1
    indexEntries.push({ seq: seqCounter, slug: 'welcome', screenshot: '', aria: '', consoleCount: 0, reachable: false, note: `不可达：会话启动失败 ${errMsg(e)}`.slice(0, 400) })
    return
  }
  attachConsoleProbe(welcomeSession)
  const welcomePage = welcomeSession.page
  await walk('welcome', async () => {
    await expect(welcomePage.locator('.welcome-view')).toBeVisible({ timeout: 20_000 })
    return welcomePage
  })
  await closeProbeSession(welcomeSession)
  welcomeSession = undefined
})

test('W2: 全状态遍历采集', async () => {
  test.setTimeout(900_000)
  try {
    session = await launchElectronSession('ai-walkthrough')
  } catch (e) {
    seqCounter += 1
    indexEntries.push({ seq: seqCounter, slug: 'session-launch', screenshot: '', aria: '', consoleCount: 0, reachable: false, note: `不可达：主会话启动失败 ${errMsg(e)}`.slice(0, 400) })
    await writeIndex().catch(() => undefined)
    return
  }
  attachConsoleProbe(session)
  const sess: ElectronSession = session
  const list = sess.page
  // 封面提示词文件所在目录取自出厂常量（E2E Node 上下文不 import src/main，直读仓库 defaults/）
  const constantsJson = await readFactoryJson<{ imageGeneration: { outputDir: string } }>('constants.json')

  try {
    await expect(list.locator('.app-header')).toBeVisible({ timeout: 20_000 })

    // ── 小说列表（空态） ──
    await walk('novel-list', async () => {
      await expect(list.locator('.novel-list-view')).toBeVisible({ timeout: 10_000 })
      return list
    })

    // ── 创建小说对话框（打开 + 填名即采集；创建动作在采集点外完成） ──
    await walk('novel-create-dialog', async () => {
      await list.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
      const dialog = list.locator('[role="dialog"]').filter({ hasText: '创建新小说' }).first()
      await expect(dialog).toBeVisible({ timeout: 10_000 })
      await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(NOVEL)
      return list
    })
    // 创建落卡：对话框可能已开着（上一采集点成功）或需要走 helper 全路径（上一采集点失败）
    try {
      const dialog = list.locator('[role="dialog"]').filter({ hasText: '创建新小说' }).first()
      if (await dialog.isVisible().catch(() => false)) {
        await dialog.getByRole('button', { name: '创建' }).click()
        await expect(dialog).toBeHidden({ timeout: 10_000 })
      } else {
        await createNovelViaUI(list, NOVEL)
      }
      await expect(list.locator('.novel-card').filter({ hasText: NOVEL }).first()).toBeVisible({ timeout: 10_000 })
      // 兜底种子文件：UI 建文件链路失败时，编辑区/封面状态仍有 .md 可用
      await seedOutlineFile(sess, NOVEL).catch(() => undefined)
    } catch { /* 后续状态各自记录不可达 */ }

    // ── 进入工作空间（重试点击与 ui-audit 同口径） ──
    try {
      const openBtn = list.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' })
      let found = sess.app.windows().find(w => w.url().includes('/novel/')) ?? null
      for (let attempt = 0; attempt < 3 && !found; attempt++) {
        await openBtn.click()
        for (let i = 0; i < 30 && !found; i++) {
          await list.waitForTimeout(500)
          found = sess.app.windows().find(w => w.url().includes('/novel/')) ?? null
        }
      }
      if (!found) throw new Error(`工作空间窗口未打开（当前窗口: ${sess.app.windows().map(w => w.url()).join(', ')}）`)
      workspace = found
      await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
    } catch { workspace = undefined }

    const W = (): Page => {
      if (!workspace) throw new Error('工作空间窗口不可用')
      return workspace
    }

    await walk('workspace-entry', async () => {
      const w = W()
      await expect(w.locator('.workspace-shell')).toBeVisible({ timeout: 5_000 })
      return w
    })

    await walk('editor-empty', async () => {
      const w = W()
      await expect(w.locator('.workspace-sidebar .file-tree-node').first()).toBeVisible({ timeout: 20_000 })
      await expect(w.locator('.workspace-center')).toBeVisible({ timeout: 5_000 })
      return w
    })

    // ── 目录树：展开 ──
    await walk('tree-expanded', async () => {
      const w = W()
      const section = w.locator('.section-btn').filter({ hasText: '总纲' })
      if (await section.count()) await section.first().click()
      await w.waitForTimeout(300)
      return w
    })

    // ── 目录树：右键菜单（顺路用它建一个 .md 文件，失败不阻断） ──
    await walk('tree-context-menu', async () => {
      const w = W()
      await w.mouse.click(1, 1)
      await expect(w.locator('.tree-context-menu')).toBeHidden()
      const node = w.locator('.file-tree-node.is-directory').filter({ hasText: '总纲' }).first()
      await node.click({ button: 'right' })
      await expect(w.locator('.tree-context-menu')).toBeVisible({ timeout: 5_000 })
      return w
    })
    try {
      const w = W()
      if (await w.locator('.tree-context-menu').isVisible().catch(() => false)) {
        await w.locator('.tree-context-menu').getByRole('menuitem', { name: '新建文件' }).click()
        const dlg = w.getByRole('dialog', { name: '新建文件' })
        await expect(dlg).toBeVisible({ timeout: 5_000 })
        await dlg.getByRole('textbox', { name: '文件名' }).fill('走查样例')
        await dlg.getByRole('button', { name: '创建' }).click()
        await expect(dlg).toBeHidden({ timeout: 10_000 })
      }
    } catch { /* 走种子文件兜底 */ }

    // ── 编辑区：打开文件 ──
    await walk('editor-open-file', async () => {
      const w = W()
      const name = (await w.locator('.file-tree-name', { hasText: '走查样例.md' }).count()) ? '走查样例.md' : '00-总纲.md'
      await w.locator('.file-tree-name', { hasText: name }).first().click()
      await expect(w.locator('.file-tab').filter({ hasText: name })).toBeVisible({ timeout: 15_000 })
      await expect(w.locator('.canvas-codemirror .cm-content')).toBeVisible({ timeout: 15_000 })
      return w
    })

    // ── 目录树：搜索态 ──
    await walk('tree-search', async () => {
      const w = W()
      const input = w.locator('.sidebar-search input')
      await input.click()
      await input.fill('总纲')
      await w.waitForTimeout(400)
      return w
    })
    try {
      const input = W().locator('.sidebar-search input')
      await input.click()
      await input.press('Escape')
    } catch { /* 搜索框不可用则跳过清空 */ }

    // ── 右侧对话面板 ──
    await walk('chat-panel', async () => {
      const w = W()
      const panel = w.locator('.workspace-panel')
      const opened = await panel.evaluate(el => el.getBoundingClientRect().width > 50).catch(() => false)
      if (!opened) {
        const toggle = w.locator('button[title="AI 助手（Ctrl+J）"]')
        await expect(toggle).toBeVisible({ timeout: 5_000 })
        await toggle.click()
      }
      await expect(panel).toBeVisible({ timeout: 5_000 })
      await w.waitForTimeout(400)
      return w
    })

    // ── 流水线面板：IPC 直建一条演示流水线（面板挂载即拉列表，须先建后开） ──
    try {
      const w = W()
      const novelId = await w.evaluate(() => {
        const match = location.hash.match(/\/novel\/(.+)/)
        return match ? decodeURIComponent(match[1]) : ''
      })
      if (novelId) {
        await w.evaluate(async (nid) => {
          await window.inkmind.pipeline.create({
            novelId: nid,
            name: '走查演示流水线',
            description: 'AI 视觉走查探针创建',
            stages: [{ id: 'stage-1', agentId: 'writer', label: '走查阶段', instruction: '写一句话开篇。', dependsOn: [], enabled: true }],
          })
        }, novelId)
      }
    } catch { /* 建线失败 → 运行弹窗采集点自记不可达 */ }

    await walk('pipeline-panel', async () => {
      const w = W()
      const panel = w.locator('section[aria-label="流水线工坊"]')
      if (!(await panel.isVisible().catch(() => false))) {
        await w.locator('.topbar-btn[title="流水线"]').click()
        await expect(panel).toBeVisible({ timeout: 5_000 })
      }
      return w
    })

    await walk('pipeline-run-dialog', async () => {
      const w = W()
      const panel = w.locator('section[aria-label="流水线工坊"]')
      const card = panel.locator('.pipeline-card').filter({ hasText: '走查演示流水线' })
      await expect(card).toBeVisible({ timeout: 5_000 })
      await card.getByRole('button', { name: '运行' }).click()
      const dialog = w.locator('.run-pipeline-modal')
      await expect(dialog).toBeVisible({ timeout: 5_000 })
      return w
    })
    try {
      const w = W()
      const dialog = w.locator('.run-pipeline-modal')
      if (await dialog.isVisible().catch(() => false)) {
        await dialog.getByRole('button', { name: '取消' }).click()
        await expect(dialog).toBeHidden({ timeout: 5_000 })
      }
      const closeBtn = w.locator('button[aria-label="关闭流水线工坊"]')
      if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click()
    } catch { /* 残留弹窗由后续 Escape 收敛 */ }

    // ── 版本历史面板（底栏页签） ──
    await walk('version-history', async () => {
      const w = W()
      // 底栏可能处于折叠态（首载无记录自动收起）：先展开再点页签
      const collapse = w.locator('.timeline-collapse')
      if ((await collapse.getAttribute('aria-expanded').catch(() => null)) === 'false') await collapse.click()
      await w.locator('.timeline-tabs').getByRole('tab', { name: '版本历史' }).click()
      await expect(w.locator('.timeline-body')).toBeVisible({ timeout: 5_000 })
      await w.waitForTimeout(400)
      return w
    })

    // ── 命令面板（Ctrl+P 文件模式） ──
    await walk('command-palette', async () => {
      const w = W()
      if (await w.locator('.command-palette').isVisible().catch(() => false)) await w.keyboard.press('Escape')
      await w.locator('.workspace-center').click()
      await w.keyboard.press('Control+p')
      await expect(w.locator('.command-palette')).toBeVisible({ timeout: 10_000 })
      return w
    })
    try { await W().keyboard.press('Escape') } catch { /* 面板已关 */ }

    // ── 封面生成对话框：入口门禁 = 封面提示词文件（封面设计目录下的 md）+ 已配置图像供应商与默认图像模型
    //    （models.json 现读，无需重启） ──
    const coverPromptRel = `${constantsJson.imageGeneration.outputDir}/封面提示词.md`
    try {
      const inkDir = join(sess.workspaceRoot, '.inkmind')
      await mkdir(inkDir, { recursive: true })
      await writeFile(join(inkDir, 'models.json'), JSON.stringify({
        providers: [],
        imageProviders: [{ id: 'mockimg', name: '走查图像供应商', baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-images', models: [{ id: 'img-1', name: '走查图像模型' }] }],
        defaultImageModelId: 'mockimg:img-1',
      }, null, 2), 'utf-8')
      // 封面提示词文件（正文即提示词）：入口按钮只在此类文件上出现
      const coverPromptAbs = join(novelDir(sess, NOVEL), ...coverPromptRel.split('/'))
      await mkdir(dirname(coverPromptAbs), { recursive: true })
      await writeFile(coverPromptAbs, '少年拾荒者站在星舟残骸前，冷蓝厚涂科幻插画风，竖版构图，右侧留出标题区。', 'utf-8')
    } catch { /* 写盘失败 → 对话框采集点自记不可达 */ }

    await walk('cover-dialog', async () => {
      const w = W()
      // 入口门控 = 封面提示词文件：经目录树过滤框定位（过滤命中自动展开沿途目录）
      const search = w.locator('.sidebar-search input')
      await search.fill('封面提示词')
      const node = w.locator(`.file-tree-node[data-tree-path="${coverPromptRel}"]`)
      await expect(node).toBeVisible({ timeout: 10_000 })
      await node.click()
      await search.fill('')
      const button = w.locator('button[aria-label="生成封面图"]')
      await expect(button).toBeVisible({ timeout: 5_000 })
      await button.click()
      const dialog = w.locator('[role="dialog"]').filter({ hasText: '生成封面图' }).first()
      await expect(dialog).toBeVisible({ timeout: 10_000 })
      return w
    })
    try {
      const w = W()
      const dialog = w.locator('[role="dialog"]').filter({ hasText: '生成封面图' }).first()
      if (await dialog.isVisible().catch(() => false)) {
        await dialog.getByRole('button', { name: '取消' }).click()
        await w.waitForTimeout(500)
      }
    } catch { /* 对话框未开 */ }

    try { await workspace?.close() } catch { /* 窗口已关 */ }
    workspace = undefined

    // ── 设置页：独立窗口，逐 tab 采集（清单与 ui-audit SettingsNav 全量同口径） ──
    try {
      const opened = sess.app.waitForEvent('window')
      await list.locator('[data-testid="settings-btn"]').first().click()
      settingsPage = await opened
      await expect(settingsPage.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })
    } catch { settingsPage = undefined }

    const S = (): Page => {
      if (!settingsPage) throw new Error('设置窗口不可用')
      return settingsPage
    }

    await walk('settings-default', async () => S())

    const settingsTabs = ['小说存放目录', '字体大小', '主题', '供应商配置', '模型与代理绑定', '图像生成', '代理配置', '自定义代理', '技能管理', '代理指令', '模型工具', 'MCP 接入', '选区快捷操作', '代理快捷建议', '用量统计', '备份与迁移', '关于作者']
    for (const item of settingsTabs) {
      await walk(`settings-${item}`, async () => {
        const s = S()
        const navBtn = s.locator('.settings-nav').getByText(item, { exact: true }).first()
        await expect(navBtn).toBeVisible({ timeout: 5_000 })
        await navBtn.click()
        await s.waitForTimeout(300)
        return s
      })
    }
    try { await settingsPage?.close() } catch { /* 窗口已关 */ }
    settingsPage = undefined

    // ── 全局助手面板（列表窗） ──
    await walk('global-assistant', async () => {
      const fab = list.locator('.ga-fab')
      await expect(fab).toBeVisible({ timeout: 5_000 })
      await fab.click()
      const panel = list.locator('.ga-panel')
      await expect(panel).toBeVisible({ timeout: 5_000 })
      await list.waitForTimeout(300)
      return list
    })
    try {
      const panel = list.locator('.ga-panel')
      if (await panel.isVisible().catch(() => false)) await panel.getByRole('button', { name: '收起面板' }).click()
    } catch { /* 面板未开 */ }
  } finally {
    await writeIndex().catch(e => console.error('[walkthrough] index.json 写出失败:', errMsg(e)))
  }
})

test('W3: 探针自检 — index.json 写出且覆盖 ≥8 个可达状态', async () => {
  test.setTimeout(60_000)
  const raw = await readFile(join(EVIDENCE_DIR, 'index.json'), 'utf-8').catch(() => '')
  expect(raw, 'index.json 未写出（遍历测试可能整体崩溃）').toBeTruthy()
  const entries = JSON.parse(raw) as IndexEntry[]
  const reachable = entries.filter(e => e.reachable)
  const unreachable = entries.filter(e => !e.reachable)
  const consoleTotal = entries.reduce((sum, e) => sum + e.consoleCount, 0)
  console.log(`[walkthrough] 采集点 ${entries.length} 个，可达 ${reachable.length}，不可达 ${unreachable.length}，console 事件 ${consoleTotal} 条`)
  for (const u of unreachable) console.log(`[walkthrough] 不可达：${u.slug} — ${u.note}`)
  expect(reachable.length).toBeGreaterThanOrEqual(8)
})

test.afterAll(async () => {
  await closeProbeSession(welcomeSession)
  await closeProbeSession(session)
})
