/**
 * 磁盘分叉（§一-34）E2E：外部更新 + 本地未保存修改 → 常驻横幅与保存双拦截。
 *
 * 覆盖 EditorLayout.vue:243（横幅以 v-if 整块替换编辑区：冻结编辑强制裁决）
 * /:994-1008（裁决）/:2115-2153（自动保存写前比较 + 分叉拦截）/:2160-2208（手动保存的
 * 分叉拦截与写前比较）/handleFileChange（分叉判定与自回声豁免）。
 * 外部写入走 editor:write-file IPC（版本仓库落盘 + AGENT_FILE_CHANGE 推送，
 * 与 AI 写盘/提案提交/工作流产物同通道；裸写盘只触发树刷新，由 DD-08 覆盖干净标签的自动同步）。
 * 手动保存走窗口级 Ctrl+S（宿主 keydown 分发，编辑区卸载期间依然可达）。
 * 不依赖模型链路。
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  closeElectronSession,
  e2eResultsRoot,
  launchElectronSession,
  type ElectronSession,
} from './helpers/electron-session'
import { createNovelViaUI, seedBodyChapter } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })

const NOVEL_NAME = '磁盘分叉验证小说'
const FILE_NAME = '分叉章.txt'
const REL_PATH = `正文/${FILE_NAME}`
const BASE = '基准内容：檐下雨声初歇。'
const EXTERNAL_1 = '磁盘新内容甲：外部工具已重写本章。'
const MY_2 = '我的第二版：保留我的版本后继续写。'
const EXTERNAL_2 = '磁盘新内容乙：第二轮外部更新。'
const MY_MANUAL = '手动保存第三版：檐下灯火已明。'
const MY_AUTO = '自动保存第四版：檐下灯火已明，风起。'
const MY_MANUAL_2 = '手动保存第五版：檐下风起。'
const EXTERNAL_3 = '磁盘新内容丙：防抖窗口内的外部裸写。'

let session: ElectronSession
let workspace: Page | undefined
let filePath: string

test.beforeAll(async () => {
  session = await launchElectronSession('disk-divergence')
  await createNovelViaUI(session.page, NOVEL_NAME)
  filePath = await seedBodyChapter(session, NOVEL_NAME, FILE_NAME, BASE)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

async function openWorkspace(): Promise<Page> {
  if (workspace && !workspace.isClosed()) return workspace
  const opened = session.app.waitForEvent('window', { timeout: 15_000 }).catch((error: unknown) => {
    throw new Error(`工作台窗口事件未触发: ${error instanceof Error ? error.message : String(error)}`)
  })
  await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  return workspace
}

async function openChapter(ws: Page): Promise<void> {
  await ws.locator('.section-btn').filter({ hasText: '正文' }).click()
  await ws.locator('.file-tree-name', { hasText: FILE_NAME }).click()
  await expect(editorOf(ws)).toBeVisible({ timeout: 15_000 })
}

/** 版本化外部写入：editor:write-file IPC 经版本仓库落盘并推送 AGENT_FILE_CHANGE。 */
async function versionedExternalWrite(ws: Page, relPath: string, content: string): Promise<void> {
  const result = await ws.evaluate(async ({ rel, text }) => {
    return window.inkmind.editor.writeFile({ filePath: rel, content: text })
  }, { rel: relPath, text: content })
  if (!result?.success) throw new Error(`外部版本化写入失败: ${relPath}`)
}

/** 保持标签脏态的同时发起版本化外部写入：持续键入使 300ms 自动保存防抖永不触发，
 *  版本事件必在 saveState==='dirty' 窗口内到达，分叉判定确定性可复现。 */
async function divergeWhileDirty(ws: Page, relPath: string, externalContent: string): Promise<void> {
  const editor = editorOf(ws)
  const typing = editor.pressSequentially('续写保持脏态', { delay: 100 })
  await versionedExternalWrite(ws, relPath, externalContent)
  await typing
}

function banner(ws: Page): Locator {
  return ws.locator('.disk-divergence-banner')
}

function editorOf(ws: Page): Locator {
  return ws.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
}

test.describe('磁盘分叉横幅与保存拦截', () => {
  test('DD-01: 外部更新命中脏标签 → 常驻横幅出现且自动保存被拦截', async () => {
    const ws = await openWorkspace()
    await openChapter(ws)
    await editorOf(ws).fill('我的未保存版本：檐下雨声初歇，我在灯下续写。')
    // 脏态可观察标志：活动标签未保存圆点出现
    await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeVisible({ timeout: 10_000 })
    await divergeWhileDirty(ws, REL_PATH, EXTERNAL_1)

    const bar = banner(ws)
    await expect(bar).toBeVisible({ timeout: 15_000 })
    await expect(bar).toContainText('磁盘内容已被外部更新，编辑器保留你的未保存版本')
    await ws.screenshot({ path: join(e2eResultsRoot, 'editor-disk-divergence', '分叉横幅.png') })

    // 自动保存拦截：防抖窗口过后磁盘仍是外部版本（未被旧缓冲覆盖）
    await ws.waitForTimeout(800)
    expect(await readFile(filePath, 'utf-8')).toBe(EXTERNAL_1)
  })

  test('DD-02: 分叉未裁决前手动保存 → 被拦截并给出指引', async () => {
    const ws = await openWorkspace()
    await expect(banner(ws)).toBeVisible()
    // 编辑区已让位横幅：窗口级 Ctrl+S 触发宿主保存入口，命中分叉拦截
    await ws.keyboard.press('Control+s')
    await expect(
      ws.locator('.n-message').filter({ hasText: '请先在编辑器顶部横幅选择' }),
    ).toBeVisible({ timeout: 10_000 })
    expect(await readFile(filePath, 'utf-8')).toBe(EXTERNAL_1)
  })

  test('DD-03: 重新加载磁盘版本 → 先确认可取消，确认后编辑器同步磁盘且横幅消失', async () => {
    const ws = await openWorkspace()
    await banner(ws).getByRole('button', { name: '重新加载磁盘版本' }).click()
    const confirmDialog = ws.locator('.n-dialog').filter({ hasText: '丢弃并重新加载' })
    await expect(confirmDialog).toBeVisible({ timeout: 10_000 })
    await confirmDialog.getByRole('button', { name: '取消' }).click()
    await expect(confirmDialog).toBeHidden({ timeout: 10_000 })
    await expect(banner(ws)).toBeVisible()
    expect(await readFile(filePath, 'utf-8')).toBe(EXTERNAL_1)
    await banner(ws).getByRole('button', { name: '重新加载磁盘版本' }).click()
    await expect(confirmDialog).toBeVisible({ timeout: 10_000 })
    await confirmDialog.getByRole('button', { name: '丢弃并重新加载' }).click()
    await expect(banner(ws)).toBeHidden({ timeout: 10_000 })
    // 横幅退场后编辑区重新挂载为磁盘内容
    await expect(editorOf(ws)).toBeVisible({ timeout: 15_000 })
    await expect(editorOf(ws)).toContainText(EXTERNAL_1, { timeout: 10_000 })
    await expect(ws.locator('.n-message').filter({ hasText: '已重新加载磁盘版本' })).toBeVisible()
    expect(await readFile(filePath, 'utf-8')).toBe(EXTERNAL_1)
  })

  test('DD-04: 保留我的版本 → 后续保存覆盖磁盘新内容', async () => {
    const ws = await openWorkspace()
    await editorOf(ws).fill(MY_2)
    await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeVisible({ timeout: 10_000 })
    await divergeWhileDirty(ws, REL_PATH, EXTERNAL_2)
    await expect(banner(ws)).toBeVisible({ timeout: 15_000 })

    await banner(ws).getByRole('button', { name: '保留我的版本' }).click()
    await expect(banner(ws)).toBeHidden({ timeout: 10_000 })
    await expect(ws.locator('.n-message').filter({ hasText: '已保留你的版本' })).toBeVisible()
    // 编辑区携未保存缓冲重新挂载，保存即覆盖磁盘新内容
    await expect(editorOf(ws)).toBeVisible({ timeout: 15_000 })
    await ws.keyboard.press('Control+s')
    await expect
      .poll(() => readFile(filePath, 'utf-8'), { timeout: 15_000 })
      .toContain(MY_2)
  })

  test('DD-05: 干净标签收到版本化外部写入 → 静默同步且不弹横幅', async () => {
    const ws = await openWorkspace()
    // 等待 DD-04 保存落定（未保存圆点消失）：自身保存回声不得误判分叉
    await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeHidden({ timeout: 15_000 })
    await expect(banner(ws)).toBeHidden()
    // 干净态下外部版本化写入走正常回读分支：编辑器同步新内容，全程无横幅
    await versionedExternalWrite(ws, REL_PATH, EXTERNAL_2)
    await expect(editorOf(ws)).toContainText(EXTERNAL_2, { timeout: 15_000 })
    await expect(banner(ws)).toBeHidden()
    expect(await readFile(filePath, 'utf-8')).toBe(EXTERNAL_2)
  })

  test('DD-06: 手动保存刷新 CAS 基准 → 下一轮自动保存不把自写误判为分叉', async () => {
    const ws = await openWorkspace()
    await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeHidden({ timeout: 15_000 })
    await editorOf(ws).fill(MY_MANUAL)
    // 抢在 300ms 防抖之前手动保存：取消排程后本次写盘即唯一一次落盘
    await ws.keyboard.press('Control+s')
    await expect.poll(() => readFile(filePath, 'utf-8'), { timeout: 15_000 }).toContain(MY_MANUAL)
    // 手动保存若未刷新磁盘基准，下一轮自动保存会拿旧基准判冲突 → 假分叉横幅
    await editorOf(ws).fill(MY_AUTO)
    await expect.poll(() => readFile(filePath, 'utf-8'), { timeout: 15_000 }).toContain(MY_AUTO)
    await expect(banner(ws)).toBeHidden()
    expect(await readFile(filePath, 'utf-8')).toBe(MY_AUTO)
  })

  test('DD-07: 防抖窗口内的外部裸写 + 手动保存 → 写前比较拒写并给出裁决指引', async () => {
    const ws = await openWorkspace()
    await expect(banner(ws)).toBeHidden()
    await editorOf(ws).fill(MY_MANUAL_2)
    // 裸写盘不产生版本事件（分叉横幅尚未出现）：手动保存必须由主侧锁内比较拦下
    await writeFile(filePath, EXTERNAL_3, 'utf-8')
    await ws.keyboard.press('Control+s')
    // 同文案的提示可能还留着 DD-02 的旧消息：只要求至少一条可见
    await expect(
      ws.locator('.n-message').filter({ hasText: '请先在编辑器顶部横幅选择' }).first(),
    ).toBeVisible({ timeout: 10_000 })
    await expect(banner(ws)).toBeVisible({ timeout: 10_000 })
    expect(await readFile(filePath, 'utf-8')).toBe(EXTERNAL_3)
  })

  test('DD-08: 外部直接改盘（不经版本仓库）→ 打开中的干净标签自动同步展示', async () => {
    const ws = await openWorkspace()
    // DD-07 以分叉横幅收尾：先按产品路径裁决（重新加载磁盘版本）再验证干净态自动同步
    if (await banner(ws).isVisible()) {
      await banner(ws).getByRole('button', { name: '重新加载磁盘版本' }).click()
      const confirmDialog = ws.locator('.n-dialog').filter({ hasText: '丢弃并重新加载' })
      await expect(confirmDialog).toBeVisible({ timeout: 10_000 })
      await confirmDialog.getByRole('button', { name: '丢弃并重新加载' }).click()
    }
    await expect(banner(ws)).toBeHidden({ timeout: 10_000 })
    // 先把当前缓冲保存成干净态（未保存圆点消失）——DD-07 之后磁盘仍是 EXTERNAL_3
    const cleanBase = '干净同步基准：窗外雨停。'
    await editorOf(ws).fill(cleanBase)
    await ws.keyboard.press('Control+s')
    await expect.poll(() => readFile(filePath, 'utf-8'), { timeout: 15_000 }).toContain(cleanBase)
    await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeHidden({ timeout: 15_000 })

    // 裸写盘：只有 fs.watch 树事件，没有 AGENT_FILE_CHANGE。打开中的标签必须自己收敛到磁盘内容
    const raw = '外部直接写盘：风从北窗灌入，灯芯一沉。'
    await writeFile(filePath, raw, 'utf-8')
    await expect(editorOf(ws)).toContainText(raw, { timeout: 15_000 })
    await expect(banner(ws)).toBeHidden()
    // 同步是「读磁盘→展示」而非用户编辑：不得把标签打成未保存态
    await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeHidden({ timeout: 10_000 })
    // 展示同步不得反向覆盖磁盘（只读同步）
    expect(await readFile(filePath, 'utf-8')).toBe(raw)
  })
})
