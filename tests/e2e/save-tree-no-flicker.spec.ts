/**
 * 专项 E2E：保存正文时目录树不闪烁 + 悬浮窗消息区可滚动布局。
 *
 * 覆盖修复：
 *   1. 保存触发 fs.watch → tree-changed → 静默刷新（不再经过 loading 态），
 *      目录树全程保持挂载，正文字数统计仍会更新（证明刷新真实发生）。
 *   2. 悬浮窗 .dock-messages 为纵向 flex 容器，.chat-message-list 具备
 *      min-height:0 + overflow-y:auto，长对话可产生纵向滚动条。
 */
import { test, expect, _electron as electron, type Page, type ElectronApplication } from '@playwright/test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { rmWithRetry } from '../helpers/cleanup'

interface FlickerMonitorResult { loadingSeen: boolean; contentRemoved: boolean }
interface FlickerMonitorWindow extends Window {
  __flickerResult?: FlickerMonitorResult
  __flickerMonitor?: { getResult: () => FlickerMonitorResult }
}

test.setTimeout(120_000)
// 失败重试会复用同一应用实例：小说名必须每次运行唯一，避免同名拒绝/窗口聚焦竞态
test.describe.configure({ retries: 0 })

// 会话独 userData 目录：避免共享 ~/.inkmind 被并发/孤儿实例污染
let configDir = ''
let configFile = ''
const novelName = `闪烁验证-${Date.now()}`

let app: ElectronApplication
let page: Page
let workspaceRoot: string

test.beforeAll(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'e2e-no-flicker-userdata-'))
  configFile = join(configDir, 'config.json')
  workspaceRoot = await mkdtemp(join(tmpdir(), 'e2e-no-flicker-'))
  writeFileSync(configFile, JSON.stringify({ workspaceRoot, novels: [], uiPreferences: {} }), 'utf-8')
  app = await electron.launch({
    args: [join(process.cwd(), 'out', 'main', 'index.js'), `--user-data-dir=${configDir}`],
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: 'test' },
  })
  page = await app.firstWindow()
  await page.evaluate(() => localStorage.clear()).catch(() => undefined)
})

test.afterAll(async () => {
  // beforeAll 失败时 app 可能未赋值：可选调用避免二次 TypeError 掩盖根因
  try { await app?.close() } finally {
    // 单次 rm 吞错会在 Windows EBUSY 时静默泄漏：统一走 rmWithRetry（退避重试），
    // 末次失败仅告警泄漏路径不掩盖用例结果；beforeAll 中途失败时目录变量可能仍为空串，判空跳过
    for (const dir of [configDir, workspaceRoot]) {
      if (dir) {
        await rmWithRetry(dir).catch(err => console.warn('[e2e] 临时目录清理失败，路径泄漏待人工清理:', dir, err))
      }
    }
  }
})

test('保存正文：目录树静默刷新（无 loading 闪烁）且字数更新', async () => {
  await expect(page.locator('.novel-list-view')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: '新建小说' }).first().click()
  const dialog = page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(novelName)
  await dialog.getByRole('button', { name: /创建/ }).click()
  const card = page.locator('.novel-card').filter({ hasText: novelName })
  await expect(card).toBeVisible({ timeout: 10_000 })
  const opened = app.waitForEvent('window')
  await card.click()
  page = await opened
  await expect(page.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })

  // 新建正文文件（避免误选 AGENTS.md：正文目录字数统计仅含 正文/ 前缀；新契约名字原样落盘须自带扩展名）
  await page.evaluate(async () => {
    await window.inkmind.editor.createEntry({ parentPath: '正文', name: '第一章.txt', type: 'file' })
  })

  // 展开正文目录并点击第一章
  const sidebar = page.locator('.workspace-sidebar')
  await expect(sidebar.locator('.tree-content')).toBeVisible({ timeout: 20_000 })
  const bodyDir = sidebar.locator('.file-tree-node.is-directory', { hasText: '正文' }).first()
  await bodyDir.click()
  await expect(sidebar.locator('.file-tree-node.is-file', { hasText: '第一章' })).toBeVisible({ timeout: 10_000 })
  await sidebar.locator('.file-tree-node.is-file', { hasText: '第一章' }).click()
  await expect(page.locator('.cm-editor')).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('.file-tab').filter({ hasText: '第一章' })).toBeVisible()

  const footerStat = page.locator('.footer-stat')

  // 持续监控：保存期间 .tree-loading 绝不出现、.tree-content 绝不消失
  // 先 await 确认 observer 已挂载，再执行键入与保存，避免挂载前瞬时变化被漏检
  await page.evaluate(() => {
    const w = window as unknown as FlickerMonitorWindow
    const root = document.querySelector('.sidebar-tree')
    if (!root) {
      w.__flickerResult = { loadingSeen: true, contentRemoved: true }
      return
    }
    let loadingSeen = document.querySelector('.tree-loading') !== null
    let contentRemoved = document.querySelector('.tree-content') === null
    const observer = new MutationObserver(() => {
      if (document.querySelector('.tree-loading')) loadingSeen = true
      if (!document.querySelector('.tree-content')) contentRemoved = true
    })
    observer.observe(root, { childList: true, subtree: true })
    w.__flickerMonitor = { getResult: () => { observer.disconnect(); return { loadingSeen, contentRemoved } } }
  })

  // 编辑并保存（触发 writeFile → fs.watch → tree-changed → 静默刷新）
  await page.locator('.cm-content').click()
  await page.keyboard.type('这是一段用于验证保存不闪烁的正文内容。')
  await page.keyboard.press('Control+s')

  // 等待监控窗口结束后收集结果
  const result = await page.evaluate(() => {
    return new Promise<FlickerMonitorResult>(resolve => {
      setTimeout(() => {
        const w = window as unknown as FlickerMonitorWindow
        if (w.__flickerMonitor) resolve(w.__flickerMonitor.getResult())
        else resolve(w.__flickerResult ?? { loadingSeen: true, contentRemoved: true })
      }, 8_000)
    })
  })
  expect(result.loadingSeen).toBe(false)
  expect(result.contentRemoved).toBe(false)

  // 静默刷新真实发生：正文字数统计从 0 变为非 0
  await expect.poll(async () => {
    // .footer-stat 唯一（EditorLayout.vue 单个 span，文本「正文 N 字」）：
    // 正则锚定「正文 … 字」结构，避免误取文本中其他数字
    const text = await footerStat.textContent() ?? ''
    const match = text.match(/正文\s*([\d,]+)\s*字/)
    return match ? parseInt(match[1].replace(/,/g, ''), 10) : 0
  }, { timeout: 15_000 }).toBeGreaterThan(0)
})

test('悬浮窗消息区：纵向 flex 布局支持滚动条', async () => {
  // 工作空间窗口 = 最后一个窗口（第一个是小说列表）；
  // 显式断言窗口数量使「前一用例未打开工作空间」的级联失败可定位
  const windows = app.windows()
  expect(windows.length, '应存在小说列表 + 工作空间两个窗口').toBeGreaterThanOrEqual(2)
  page = windows[windows.length - 1]
  await expect(page.locator('.workspace-shell')).toBeVisible()

  await page.getByRole('button', { name: '写作助手（绑定当前文件）' }).click()
  const dock = page.locator('.floating-assistant')
  await expect(dock).toBeVisible()

  const layout = await dock.evaluate(el => {
    const messages = el.querySelector('.dock-messages') as HTMLElement | null
    if (!messages) return { messagesFound: false } as const
    const style = getComputedStyle(messages)
    const list = messages.querySelector('.chat-message-list') as HTMLElement | null
    const listStyle = list ? getComputedStyle(list) : null
    return {
      messagesFound: true,
      display: style.display,
      flexDirection: style.flexDirection,
      minHeight: style.minHeight,
      listFound: list !== null,
      listOverflowY: listStyle?.overflowY ?? null,
      listMinHeight: listStyle?.minHeight ?? null,
    }
  })
  expect(layout.messagesFound).toBe(true)
  expect(layout.display).toBe('flex')
  expect(layout.flexDirection).toBe('column')
  expect(layout.minHeight).toBe('0px')
  expect(layout.listFound).toBe(true)
  expect(layout.listOverflowY).toBe('auto')
  expect(layout.listMinHeight).toBe('0px')
})
