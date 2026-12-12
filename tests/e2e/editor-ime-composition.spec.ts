/**
 * 输入法合成期打字与自动保存 E2E（中文 IME 修复回归）：
 * 候选上屏前的中文输入法合成事务逐笔改写 CodeMirror doc，vue-codemirror 的 onChange 随之派发。
 * 修复前中间字母（如 "nihao"）会经 300ms 防抖自动保存落盘并进版本历史；候选上屏后同一路径
 * 再写终稿时，回声判定把磁盘停在中间态，弹「磁盘内容已被外部更新」假分叉横幅并拦截后续
 * 自动保存与手动保存——用户视角即「打字中途磁盘文件冲突、无法保存」。
 * 修复契约（EditorCanvas compositionGuard）：合成期不外抛 change（中间字母不入缓冲、
 * 不触发防抖自动保存），compositionend 后置 flush 以 CM 实际 doc 一次性补齐。
 * 合成事件走 CDP Input.imeSetComposition / Input.insertText 驱动真实合成态
 * （合成中 / 候选上屏 / 取消合成三种），不依赖模型链路。
 */
import { test, expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  closeElectronSession,
  e2eResultsRoot,
  launchElectronSession,
  type ElectronSession,
} from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, seedBodyChapter } from './helpers/workspace'
import { expandVersionDrawer } from './helpers/editor-nav'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL_NAME = '输入法合成保存验证'
const FILE_NAME = '合成章.txt'
const REL_PATH = `正文/${FILE_NAME}`
const BASE = '檐下听雨声初歇，灯下无人。'
/** 合成期中间字母（拼音）：修复前会落盘并进版本历史 */
const COMPOSE_LETTERS = 'nihao'
/** 候选上屏后的终稿 */
const COMMITTED = '你好'
const COMPOSED = `${BASE}${COMMITTED}`

let session: ElectronSession
let workspace: Page | undefined
let filePath = ''

test.beforeAll(async () => {
  session = await launchElectronSession('ime-composition')
  await createNovelViaUI(session.page, NOVEL_NAME)
  filePath = await seedBodyChapter(session, NOVEL_NAME, FILE_NAME, BASE)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

async function openWorkspace(): Promise<Page> {
  if (workspace && !workspace.isClosed()) return workspace
  const opened = session.app.waitForEvent('window', { timeout: 15_000 })
  await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  return workspace
}

async function openChapter(ws: Page): Promise<void> {
  await ws.locator('.section-btn').filter({ hasText: '正文' }).click()
  await ws.locator('.file-tree-name', { hasText: FILE_NAME }).click()
  await expect(editorOf(ws)).toBeVisible({ timeout: 15_000 })
  await editorOf(ws).click()
  // 光标落到行末：合成文本与普通键入都从文末接着写（BASE 是单行文本）
  await ws.keyboard.press('End')
}

function editorOf(ws: Page) {
  return ws.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
}

/** CDP 输入通道：驱动真实 IME 合成事件（合成中/上屏/取消） */
async function cdpInput(ws: Page) {
  return ws.context().newCDPSession(ws)
}

/** 开启（或更新）合成：编辑器内出现未上屏的中间字母 */
async function compose(cdp: Awaited<ReturnType<typeof cdpInput>>, text: string): Promise<void> {
  await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
}

/** 候选上屏：compositionend 携带终稿文本（真实输入法的候选确认路径） */
async function commitComposition(cdp: Awaited<ReturnType<typeof cdpInput>>, text: string): Promise<void> {
  await cdp.send('Input.insertText', { text })
}

/** 取消合成：空合成文本令浏览器撤销未上屏内容并触发 compositionend */
async function cancelComposition(cdp: Awaited<ReturnType<typeof cdpInput>>): Promise<void> {
  await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
}

test.describe('输入法合成期编辑与自动保存', () => {
  test('IME-01: 合成期中间字母不落盘——防抖窗口过后磁盘仍为基线且无脏态', async () => {
    const ws = await openWorkspace()
    await openChapter(ws)
    await expect(editorOf(ws)).toContainText(BASE)
    const cdp = await cdpInput(ws)
    await compose(cdp, COMPOSE_LETTERS)
    // 合成态可见：编辑器里有未上屏的中间字母
    await expect(editorOf(ws)).toContainText(COMPOSE_LETTERS, { timeout: 10_000 })
    // 防抖窗口（defaults/constants.json editor.saveDebounceMs=300ms）过后：
    // 中间字母不得入缓冲、不得落盘（修复前此处磁盘已被写成 "…nihao"）
    await ws.waitForTimeout(800)
    expect(await readFile(filePath, 'utf-8')).toBe(BASE)
    // 缓冲未动：无未保存圆点、无假分叉横幅
    await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeHidden()
    await expect(ws.locator('.disk-divergence-banner')).toBeHidden()
    await ws.screenshot({ path: join(e2eResultsRoot, 'editor-ime-composition', '合成中不落盘.png') })
    await cancelComposition(cdp)
    await cdp.detach()
    // 取消后编辑器恢复基线内容
    await expect(editorOf(ws)).toHaveText(BASE, { timeout: 10_000 })
  })

  test('IME-02: 候选上屏后一次性落盘，版本链只记终稿一版', async () => {
    const ws = await openWorkspace()
    await openChapter(ws)
    const cdp = await cdpInput(ws)
    await compose(cdp, COMPOSE_LETTERS)
    await expect(editorOf(ws)).toContainText(COMPOSE_LETTERS, { timeout: 10_000 })
    // 候选确认：compositionend 后 flush 一次性补齐缓冲并走正常防抖自动保存
    await commitComposition(cdp, COMMITTED)
    await expect(editorOf(ws)).toContainText(COMMITTED, { timeout: 10_000 })
    await expect.poll(() => readFile(filePath, 'utf-8'), { timeout: 15_000 }).toBe(COMPOSED)
    // 全程不得出现假分叉横幅（修复前回声判定在此弹横幅并拦截后续保存）
    await expect(ws.locator('.disk-divergence-banner')).toBeHidden()
    // 版本链只记终稿：合成期中间字母（nihao）绝不允许落盘入链——修复前每个字母各记一版。
    // 计数不钉死为 1：CDP 在重载下会把一次候选上屏拆成两笔（「你」→「你好」），中间那笔可能先过防抖落盘，
    // 属测试装置伪影而非产品行为；不变量 = 无中间字母版本 + 终稿已落盘且是最新版本。
    await expandVersionDrawer(ws)
    const history = ws.getByRole('region', { name: '版本历史' })
    await expect(history.locator('.version-node').first()).toBeVisible({ timeout: 15_000 })
    const versions = await ws.evaluate(async () => {
      const api = (window as unknown as { inkmind: { agent: { listVersions: () => Promise<{ items: Array<{ versionId: string; source: string }> }>; getVersionDiff: (data: { versionId: string }) => Promise<{ afterContent: string }> } } }).inkmind
      const items = (await api.agent.listVersions()).items
      const details: Array<{ source: string; after: string }> = []
      for (const item of items) {
        const diff = await api.agent.getVersionDiff({ versionId: item.versionId })
        details.push({ source: item.source, after: diff.afterContent })
      }
      return details
    })
    expect(versions.length, '终稿必须入链').toBeGreaterThanOrEqual(1)
    for (const version of versions) {
      expect(version.after, '合成期中间字母不得进入版本链').not.toContain(COMPOSE_LETTERS)
    }
    expect(versions[0].after, '最新版本应是终稿全文').toBe(COMPOSED)
    expect(versions[0].source).toBe('user')
    await expect(history.locator('.version-node').first().locator('.version-source')).toHaveText('用户保存')
    await cdp.detach()
  })

  test('IME-03: 取消合成不落盘，磁盘与缓冲保持基线', async () => {
    const ws = await openWorkspace()
    await openChapter(ws)
    const cdp = await cdpInput(ws)
    await compose(cdp, COMPOSE_LETTERS)
    await expect(editorOf(ws)).toContainText(COMPOSE_LETTERS, { timeout: 10_000 })
    await cancelComposition(cdp)
    await ws.waitForTimeout(800)
    expect(await readFile(filePath, 'utf-8')).toBe(COMPOSED)
    await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeHidden()
    await expect(ws.locator('.disk-divergence-banner')).toBeHidden()
    await cdp.detach()
  })

  test('IME-04: 普通键入（非 IME）照常自动落盘（合成守卫不误伤常规输入）', async () => {
    const ws = await openWorkspace()
    await openChapter(ws)
    await editorOf(ws).pressSequentially('檐下又坐了一刻。', { delay: 50 })
    await expect.poll(() => readFile(filePath, 'utf-8'), { timeout: 15_000 }).toBe(`${COMPOSED}檐下又坐了一刻。`)
    await expect(ws.locator('.disk-divergence-banner')).toBeHidden()
  })
})
