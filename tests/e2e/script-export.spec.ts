/**
 * 剧本导出 e2e：真实 Electron 中经 UI 菜单与 preload IPC 导出 剧本/*.script，
 * 验证 TXT/HTML/PDF 三格式真实落盘（PDF 经隐藏窗口 printToPDF 全链）。
 *
 * 保存对话框为主进程原生对话框：经 electronApp.evaluate 注入确定性桩（返回临时路径），
 * 其余全部走真实链路（枚举、解析、装配、打印、写盘）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS, reopenWorkspace } from './helpers/workspace'

const NOVEL = '剧本导出验证'
const SCRIPT_A = '剧本/0001-夜雨.script'

const SAMPLE_A = `〔集〕第1集 夜雨

场1 内景 老宅书房 夜
人物：沈砚、管家

> 雨点砸在窗棂上。

沈砚（低声）：把灯点上。
管家：是。

场2 外景 老宅院 夜
人物：沈砚

> 沈砚站在雨里。
`

const SAMPLE_B = `〔集〕第2集 回声

场1 内景 老宅书房 日
人物：顾秋

> 顾秋推开门，屋里没有人。

顾秋：有人吗？
`

let ctx: ElectronSession
let workspace: Page
let exportDir = ''

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const scriptAbs = (...parts: string[]): string => join(novelDir(ctx, NOVEL), ...parts)

test.beforeAll(async () => {
  ctx = await launchElectronSession('script-export')
  await createNovelViaUI(ctx.page, NOVEL, { kind: 'screenplay' })
  await mkdir(scriptAbs('剧本'), { recursive: true })
  await writeFile(scriptAbs('剧本', '0001-夜雨.script'), SAMPLE_A, 'utf-8')
  await writeFile(scriptAbs('剧本', '0002-回声.script'), SAMPLE_B, 'utf-8')
  exportDir = await mkdtemp(join(tmpdir(), 'inkmind-script-export-e2e-'))
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
  await rm(exportDir, { recursive: true, force: true }).catch(() => undefined)
})

/** 打开工作台并点开集文件（每用例独立窗口太慢，串行复用同一窗口） */
async function openScript(path: string): Promise<Page> {
  if (!workspace || workspace.isClosed()) {
    workspace = await reopenWorkspace(ctx.app, ctx.page, NOVEL)
  }
  const tree = workspace.getByRole('tree', { name: '作品文件树' })
  const fileNode = tree.locator(`.file-tree-node[data-tree-path="${path}"]`)
  // 「剧本」目录节点是展开/收起开关：上一用例展开过后再点会收起，文件节点随之不可见
  if (!(await fileNode.isVisible().catch(() => false))) {
    await tree.locator('.file-tree-node[data-tree-path="剧本"]').click()
  }
  await fileNode.click()
  await expect(workspace.locator('.file-tab.active')).toContainText(path.split('/').pop() as string)
  return workspace
}

/** 原生保存对话框桩：只替换返回值，导出链路其余部分全真 */
async function stubSaveDialog(filePath: string): Promise<void> {
  await ctx.app.evaluate(async ({ dialog }, target: string) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: target })) as typeof dialog.showSaveDialog
  }, filePath)
}

interface ExportReceipt {
  canceled?: boolean
  success?: boolean
  path?: string
  format?: string
  episodeCount?: number
}

/** 经 preload 的真实 IPC 通道导出（与菜单点击同一入口） */
async function exportViaIpc(ws: Page, payload: Record<string, unknown>, timeoutMs = 180_000): Promise<{ receipt: ExportReceipt | null; timedOut: boolean; ms: number }> {
  return await ws.evaluate(async ({ payload: raw, timeoutMs: budget }) => {
    const started = Date.now()
    const api = (window as unknown as { inkmind: { editor: { exportScript: (data: unknown) => Promise<unknown> } } }).inkmind
    const outcome = await Promise.race([
      api.editor.exportScript(raw).then(receipt => ({ receipt })),
      new Promise<{ timedOut: true }>(resolve => setTimeout(() => resolve({ timedOut: true }), budget)),
    ]) as { receipt?: unknown; timedOut?: true }
    return { receipt: (outcome.receipt ?? null) as never, timedOut: outcome.timedOut === true, ms: Date.now() - started }
  }, { payload, timeoutMs })
}

async function assertPdf(path: string): Promise<void> {
  const info = await stat(path)
  expect(info.isFile()).toBe(true)
  expect(info.size).toBeGreaterThan(1_000)
  const head = (await readFile(path)).subarray(0, 5).toString('latin1')
  expect(head).toBe('%PDF-')
}

test('UI 菜单：单集 PDF 导出真实落盘', async () => {
  const target = join(exportDir, 'single.pdf')
  await stubSaveDialog(target)
  const ws = await openScript(SCRIPT_A)
  await ws.locator('.script-panel-action', { hasText: '导出' }).click()
  await ws.getByText('PDF（标准剧本版式）', { exact: true }).click()
  await expect.poll(async () => (await stat(target).catch(() => null))?.isFile() ?? false, { timeout: 120_000 }).toBe(true)
  await assertPdf(target)
})

test('IPC：全剧 PDF 合并导出（两集）', async () => {
  const target = join(exportDir, 'all.pdf')
  await stubSaveDialog(target)
  const ws = await openScript(SCRIPT_A)
  const result = await exportViaIpc(ws, { all: true, format: 'pdf' })
  expect(result.timedOut).toBe(false)
  expect(result.receipt).toMatchObject({ canceled: false, success: true, format: 'pdf', episodeCount: 2 })
  await assertPdf(target)
})

test('IPC：TXT 与 HTML 导出内容契约', async () => {
  const ws = await openScript(SCRIPT_A)
  const txtTarget = join(exportDir, 'single.txt')
  await stubSaveDialog(txtTarget)
  const txt = await exportViaIpc(ws, { path: SCRIPT_A, format: 'txt' })
  expect(txt.receipt).toMatchObject({ success: true, format: 'txt', episodeCount: 1 })
  const txtContent = await readFile(txtTarget, 'utf-8')
  expect(txtContent).toContain('第1集 夜雨')
  expect(txtContent).toContain('场1 内景 老宅书房 夜')
  expect(txtContent).toContain('沈砚（低声）：把灯点上。')

  const htmlTarget = join(exportDir, 'all.html')
  await stubSaveDialog(htmlTarget)
  const html = await exportViaIpc(ws, { all: true, format: 'html' })
  expect(html.receipt).toMatchObject({ success: true, format: 'html', episodeCount: 2 })
  const htmlContent = await readFile(htmlTarget, 'utf-8')
  expect(htmlContent).toContain('<!doctype html>')
  expect(htmlContent).toContain('title-page')
  expect(htmlContent).toContain('第2集 回声')
})
