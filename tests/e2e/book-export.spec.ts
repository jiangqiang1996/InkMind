/**
 * 整书导出为单 txt e2e：目录树「正文」右键菜单入口 → 主进程章节枚举/装配/落盘全链。
 *
 * 覆盖：菜单项仅在「正文」目录出现；保存对话框选定后导出文件内容 = 书名 + 各章「章节名 / 正文」
 * 空行分隔（标题行按文件名装配）；导出后 toast 反馈由渲染层消费（不阻塞文件断言）。
 * 保存对话框为主进程原生对话框：测试经 electronApp.evaluate 注入确定性桩（返回临时路径），
 * 其余全部走真实链路（枚举、装配、写盘）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, seedBodyChapter } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

const NOVEL_NAME = '整书导出测试小说'

let ctx: ElectronSession
let workspace: Page
let exportPath = ''
let menuLabel = ''

test.beforeAll(async () => {
  const factory = JSON.parse(await readFile(join(process.cwd(), 'defaults', 'constants.json'), 'utf-8')) as {
    bookExport: { menuLabel: string }
  }
  menuLabel = factory.bookExport.menuLabel

  ctx = await launchElectronSession('book-export')
  await createNovelViaUI(ctx.page, NOVEL_NAME)
  const dir = await mkdtemp(join(tmpdir(), 'inkmind-book-export-'))
  exportPath = join(dir, `导出-${NOVEL_NAME}.txt`)
  // 保存对话框桩：仅替换返回值，导出链路的枚举/装配/写盘仍走真实实现
  await ctx.app.evaluate(async ({ dialog }, filePath: string) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog
  }, exportPath)
})

test.afterAll(async () => {
  await closeElectronSession(ctx).catch(() => undefined)
  if (exportPath) await rm(join(exportPath, '..'), { recursive: true, force: true }).catch(() => undefined)
})

/** 打开小说工作台窗口（与 02-editor.spec.ts 同口径） */
async function openWorkspace(): Promise<Page> {
  if (workspace && !workspace.isClosed()) return workspace
  const opened = ctx.app.waitForEvent('window').catch(() => null)
  await ctx.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? await (async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      for (const candidate of ctx.app.windows()) {
        if (await candidate.locator('.workspace-shell').isVisible().catch(() => false)) return candidate
      }
      await ctx.page.waitForTimeout(100)
    }
    throw new Error('未找到小说工作台窗口')
  })()
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  return workspace
}

test('正文右键菜单含整书导出入口，导出文件为「书名 + 章节」单 txt', async () => {
  // 预置两章（标题行 + 空行 + 全角缩进段落，与落盘契约一致）
  await seedBodyChapter(ctx, NOVEL_NAME, '0001-开端.txt', '第1章 开端\n\n　　夜色像墨汁一样浸透了整条街道。\n　　他独自走在回家的路上。\n')
  await seedBodyChapter(ctx, NOVEL_NAME, '0002-转折.txt', '第2章 转折\n\n　　风轻轻吹过，带来了远处桂花的香气。\n')

  const ws = await openWorkspace()
  // 目录树「正文」节点右键 → 菜单出现导出入口
  await ws.locator('.section-btn').filter({ hasText: '正文' }).first().click()
  const bodyNode = ws.locator('.file-tree-node[data-tree-path="正文"]').first()
  await expect(bodyNode).toBeVisible({ timeout: 15_000 })
  await bodyNode.click({ button: 'right' })
  const menu = ws.locator('.tree-context-menu')
  await expect(menu).toBeVisible({ timeout: 10_000 })
  const exportItem = menu.getByRole('menuitem', { name: menuLabel })
  await expect(exportItem).toBeVisible()
  await ws.screenshot({ path: join(e2eResultsRoot, 'book-export-menu.png') })

  await exportItem.click()

  // 导出文件落盘且内容契约成立（书名 → 空行 → 章节标题行（含序号）→ 空行 → 正文；不输出任何其它标记）
  await expect.poll(async () => (await stat(exportPath).catch(() => null))?.isFile() ?? false, { timeout: 30_000 }).toBe(true)
  const text = (await readFile(exportPath, 'utf-8')).replace(/\r\n/g, '\n')
  const blocks = text.trim().split('\n\n')
  expect(blocks).toEqual([
    NOVEL_NAME,
    '第1章 开端',
    '　　夜色像墨汁一样浸透了整条街道。\n　　他独自走在回家的路上。',
    '第2章 转折',
    '　　风轻轻吹过，带来了远处桂花的香气。',
  ])

  // 导出只重组文本、不改写作者内容：源章节文件保持原样（标题行仍带序号）
  const source = await readFile(join(novelDir(ctx, NOVEL_NAME), '正文', '0001-开端.txt'), 'utf-8')
  expect(source.split(/\r?\n/)[0]).toBe('第1章 开端')
})

test('非正文目录不出现整书导出入口（保持书级操作语义）', async () => {
  const ws = await openWorkspace()
  const designNode = ws.locator('.file-tree-node[data-tree-path="设计"]').first()
  if (!(await designNode.isVisible().catch(() => false))) {
    // 「设计」可能是折叠的顶层目录：展开后再右键
    await ws.locator('.section-btn').filter({ hasText: '设计' }).first().click().catch(() => undefined)
  }
  await expect(designNode).toBeVisible({ timeout: 10_000 })
  await designNode.click({ button: 'right' })
  const menu = ws.locator('.tree-context-menu')
  await expect(menu).toBeVisible({ timeout: 10_000 })
  await expect(menu.getByRole('menuitem', { name: menuLabel })).toHaveCount(0)
  // 关闭菜单，避免影响后续用例
  await ws.keyboard.press('Escape')
})
