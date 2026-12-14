/**
 * 真实模型 E2E：目录全删后的功能闭环验证。
 *
 * 前置：删除小说工作空间全部预设顶层目录与根级文件（受控目录与普通目录同权删除），
 * 验证缺目录态下应用功能正常、目录可手动重建、AI 写入路径自愈：
 *   T1 缺目录态：树与快捷导航收敛为空，无渲染进程报错
 *   T2 手动重建：根菜单新建目录经预设快捷方式落盘，新建文件自由命名落盘
 *   T3 真实模型写入：对话指令 write 直写正文/第一章.txt（目录已在 T2 重建）
 *   T4 真实模型自愈：UI 删除正文后对话指令写入 → 写入侧 mkdir 自动补建目录并落盘
 *   T5 全程无渲染进程报错
 *
 * 模型走环境注入的 provider 目标，provider 不可达时整组跳过。
 */
import { readFileSync, writeFileSync, copyFileSync, rmSync, mkdirSync, existsSync, readdirSync, statSync } from 'node:fs'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { rmWithRetry } from '../helpers/cleanup'
import { probeRealModel, resolveRealModelTarget, seedRealModelProvider, writeRealModelBindings, type RealModelTarget } from '../helpers/model-preflight'
import { novelDir as resolveNovelDir } from './helpers/workspace'
import { encryptTestSecret } from './helpers/mock-credentials'

/** 环境注入的 provider 目标；未配置时整组跳过。 */
let realModel: RealModelTarget | null = null

const configDir = join(homedir(), '.inkmind')
const configFile = join(configDir, 'config.json')
const novelName = '缺目录态真实模型验证'

const uiErrors: string[] = []

let app: ElectronApplication
let page: Page
let workspace: Page
let workspaceRoot: string
let backupFile: string
let hadOriginalConfig = false

// 书号解耦：目录名=随机 ID，按展示名经 novels.json 记录反查（helper 单一来源）
const novelDir = () => resolveNovelDir({ workspaceRoot, configFile }, novelName)

/** 轮询等待一轮对话收敛：发送按钮恢复（含错误态）即视为结束 */
async function waitForTurnSettled(timeoutMs = 180_000) {
  await expect(workspace.locator('.abort-btn')).toBeVisible({ timeout: 15_000 }).catch(() => undefined)
  await expect.poll(async () => {
    const hint = workspace.locator('.chat-message').last().locator('.error-hint')
    if (await hint.count()) {
      console.log('[turn-error]', ((await hint.first().textContent()) ?? '').trim())
      return 'settled'
    }
    return (await workspace.locator('.workspace-panel.open').locator('.abort-btn').count()) === 0 ? 'settled' : 'running'
  }, { timeout: timeoutMs, intervals: [2_000] }).toBe('settled')
}

/** 发写入指令并等待文件内容落盘：真实模型偶发只回文本不调工具，
 *  落盘未现时追问一轮（同会话上下文延续，第二轮必调工具） */
async function sendWriteAndWaitFile(relPath: string, marker: string, prompt: string) {
  const panel = workspace.locator('.workspace-panel.open')
  const fileAbs = join(novelDir(), ...relPath.split('/'))
  const contentMatches = async () => {
    // 契约 = 缺目录自愈补建 + 写入落盘；marker 仅引导模型，真实模型可能附加措辞——
    // 钉 marker 子串会把「模型文风抖动」误判为「写入链路故障」（曾确定性误杀），存在且非空即证明写入发生
    try { return (await readFile(fileAbs, 'utf-8')).trim().length > 0 } catch { return false }
  }
  await panel.locator('.chat-textarea textarea').fill(prompt)
  await panel.locator('.send-btn').click()
  await waitForTurnSettled()
  await expect(workspace.locator('.chat-message').last().locator('.error-hint')).toHaveCount(0)
  if (await contentMatches()) return
  // 真实模型偶发只回文本不调工具：同会话上下文延续逐轮追问，直到写入落地（最多 3 轮追问）
  for (let round = 0; round < 3; round++) {
    await panel.locator('.chat-textarea textarea').fill(`上一轮你没有调用写入工具。请立即调用写入工具，把 ${relPath} 的内容写为：${marker}。只回复两个字：收到`)
    await panel.locator('.send-btn').click()
    await waitForTurnSettled()
    await expect(workspace.locator('.chat-message').last().locator('.error-hint')).toHaveCount(0)
    if (await contentMatches()) return
  }
  await expect.poll(contentMatches, { timeout: 15_000, intervals: [1_000] }).toBe(true)
}

/** 播种真实模型夹具到工作空间 .inkmind：绑定、供应商条目与可选加密凭据。 */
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

// 崩溃残留兜底：清扫 %TEMP% 中超过 1 天未修改的 e2e-missing-dirs-* 临时工作区（工作区无凭据，纯垃圾清理）
let staleSwept = false
function sweepStaleTempWorkspaces() {
  if (staleSwept) return
  staleSwept = true
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith('e2e-missing-dirs-')) continue
      const dir = join(tmpdir(), name)
      try {
        if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true })
      } catch { /* 单个目录失败跳过 */ }
    }
  } catch { /* tmpdir 读取失败整体跳过 */ }
}
/** 右键树容器打开合成根菜单：直接向 .sidebar-tree 派发 contextmenu，
 *  不依赖空白区坐标——空树时 boundingBox 会等待不存在的节点 */
async function openRootMenu() {
  await workspace.mouse.click(1, 1)
  await expect(workspace.locator('.tree-context-menu')).toBeHidden()
  await workspace.locator('.sidebar-tree').evaluate(el => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 240, clientY: 420 }))
  })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  return menu
}

test.describe.configure({ mode: 'serial', timeout: 240_000, retries: 2 })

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

test.beforeAll(async () => {
  sweepStaleTempWorkspaces()
  mkdirSync(configDir, { recursive: true })
  backupFile = join(configDir, `e2e-missing-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bak`)
  hadOriginalConfig = existsSync(configFile)
  if (hadOriginalConfig) copyFileSync(configFile, backupFile)
  workspaceRoot = await mkdtemp(join(tmpdir(), 'e2e-missing-dirs-'))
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

  await seedModelConfig(workspaceRoot)

  // 删除全部预设顶层目录与根级文件（受控目录与普通目录同权删除）
  for (const name of ['设计', '总纲', '卷纲', '章纲', '正文', '资料库', 'AGENTS.md']) {
    await rm(join(novelDir(), name), { recursive: true, force: true })
  }
  // 树为磁盘快照：重载工作台窗口读取删除后的实况
  await workspace.reload()
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
})

test.afterAll(async () => {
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
})

test('T1 缺目录态：树与快捷导航收敛为空且无报错', async () => {
  await expect(workspace.locator('.tree-content > .file-tree-node-wrapper')).toHaveCount(0)
  await expect(workspace.locator('.section-btn')).toHaveCount(0)
  for (const name of ['设计', '总纲', '卷纲', '章纲', '正文', '资料库']) {
    expect(existsSync(join(novelDir(), name))).toBe(false)
  }
})

test('T2 手动重建：预设快捷方式与自由命名同口径落盘', async () => {
  // 顶层全空：六个预设快捷方式全开，经快捷方式重建正文
  let menu = await openRootMenu()
  await menu.getByRole('menuitem', { name: '新建目录' }).click()
  const dirDialog = workspace.getByRole('dialog', { name: '新建目录' })
  await expect(dirDialog).toBeVisible()
  expect(await dirDialog.locator('.directory-option-name').allTextContents())
    // 顶层清单固定八项（含剧本轨，落在三层规划之外）：契约主断言在
    // tests/unit/shared/design-catalog.spec.ts（顶层清单恰为八项），此处只钉同一份集合与顺序
    .toEqual(['设计', '伏笔', '总纲', '卷纲', '章纲', '正文', '剧本', '资料库'])
  // 按目录名精确命中：整 chip 的 hasText 子串匹配会连带命中「章纲」（描述含「与正文同构同 stem」），
  // 卡片自身是 button，用 role+name 一次定位到唯一项
  await dirDialog.getByRole('button', { name: /^正文/ }).click()
  await dirDialog.getByRole('button', { name: '创建' }).click()
  await expect(dirDialog).toBeHidden()
  await expect(workspace.locator('.file-tree-node[data-tree-path="正文"]')).toBeVisible({ timeout: 10_000 })

  // 根级文件自由命名重建
  menu = await openRootMenu()
  await menu.getByRole('menuitem', { name: '新建文件' }).click()
  const fileDialog = workspace.getByRole('dialog', { name: '新建文件' })
  await expect(fileDialog).toBeVisible()
  await fileDialog.getByRole('textbox', { name: '文件名' }).fill('第一章.txt')
  await fileDialog.getByRole('button', { name: '创建' }).click()
  await expect(fileDialog).toBeHidden()
  await expect(workspace.locator('.file-tree-node[data-tree-path="第一章.txt"]')).toBeVisible({ timeout: 10_000 })
})

test('T3 真实模型写入：对话指令直写已重建目录下的文件', { retries: 2 }, async () => {
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
  await workspace.waitForFunction(
    () => document.querySelector('.agent-select')?.textContent?.includes('通用代理'),
    { timeout: 20_000 },
  )
  await sendWriteAndWaitFile('正文/第一章.txt', '初稿完成', '请使用写入工具把正文/第一章.txt 的内容写为：初稿完成。只回复两个字：收到')
})

test('T4 真实模型自愈：删除正文后对话写入自动补建目录', { retries: 2 }, async () => {
  // UI 删除正文目录（受控目录同权删除）
  await workspace.locator('.file-tree-node[data-tree-path="正文"]').click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '删除' }).click()
  const confirmDialog = workspace.locator('.n-dialog').filter({ hasText: '确认删除' })
  await expect(confirmDialog).toBeVisible()
  await confirmDialog.getByRole('button', { name: '删除' }).click()
  await expect.poll(() => existsSync(join(novelDir(), '正文')), { timeout: 10_000 }).toBe(false)

  // 缺目录态下发写入指令：写入侧 mkdir 自愈补建正文并落盘
  await sendWriteAndWaitFile('正文/第一章.txt', '自愈成功', '请使用写入工具把正文/第一章.txt 的内容写为：自愈成功。只回复两个字：收到')
  // 树随 fs.watch 刷新：自愈目录可见；子节点需展开正文后才进 DOM
  await expect(workspace.locator('.file-tree-node[data-tree-path="正文"]')).toBeVisible({ timeout: 15_000 })
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
  await expect(workspace.locator('.file-tree-node[data-tree-path="正文/第一章.txt"]')).toBeVisible({ timeout: 15_000 })
})

test('T4b 确定性自愈：直写已删除目录经写入侧 mkdir 补建', async () => {
  // 真实模型存在「两轮都不调 write 工具」的合规抖动（T4 偶发根因）：写入侧自愈契约本身
  // 与模型无关——经 editor:writeFile 直写已删除目录，目录与文件必须补建落盘
  await workspace.locator('.file-tree-node[data-tree-path="正文"]').click({ button: 'right' })
  const menu = workspace.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '删除' }).click()
  const confirmDialog = workspace.locator('.n-dialog').filter({ hasText: '确认删除' })
  await expect(confirmDialog).toBeVisible()
  await confirmDialog.getByRole('button', { name: '删除' }).click()
  await expect.poll(() => existsSync(join(novelDir(), '正文')), { timeout: 10_000 }).toBe(false)

  const result = await workspace.evaluate(async () =>
    await window.inkmind.editor.writeFile({ filePath: '正文/直写自愈.txt', content: '直写补建目录验证。' })) as { success: boolean }
  expect(result.success).toBe(true)
  await expect.poll(() => readFile(join(novelDir(), '正文', '直写自愈.txt'), 'utf-8').catch(() => ''), { timeout: 10_000 }).toBe('直写补建目录验证。')
  // 树随 fs.watch 刷新：补建目录与文件在树中可见
  await expect(workspace.locator('.file-tree-node[data-tree-path="正文"]')).toBeVisible({ timeout: 15_000 })
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
  await expect(workspace.locator('.file-tree-node[data-tree-path="正文/直写自愈.txt"]')).toBeVisible({ timeout: 15_000 })
})

test('T5 全程无渲染进程报错', async () => {
  const meaningful = uiErrors.filter(e => !/source map|Sourcemap|DevTools|favicon/i.test(e))
  if (meaningful.length) console.log('[UI-ERRORS]', JSON.stringify(meaningful, null, 1))
  expect(meaningful).toEqual([])
})
