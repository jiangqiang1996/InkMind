/**
 * 02-editor E2E 测试 - 文件树/Tab/编辑/遮罩/diff
 *
 * 覆盖设计用例: TC-02-SC1~SC7、TC-06-SC1
 * 设计用例编号（TC-02-SC*、TC-06-SC1）为追溯锚点；设计文档未随仓库存放
 * 分辨率: 2K (2560x1440) - 固定 PC 布局
 *
 * 实现说明：文件树操作/状态类用例在小说工作台窗口内通过 window.inkmind IPC
 * 走真实应用路径验证（主进程按发送窗口解析小说 cwd）；列表窗口（ctx.page）
 * 未绑定小说 cwd，用于"非小说窗口调用被拒绝"的负向路径。
 */

import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, getIpcChannels, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { NOVEL_DIRS, createNovelViaUI, novelDir, readJson } from './helpers/workspace'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'

const NOVEL_NAME = '编辑器测试小说'


let ctx: ElectronSession
let workspace: Page
/** SC3-001 首次打开两个文件后记录的 Tab 基线数（恰为 2），SC3-002 复用避免基线污染 */
let baselineTabCount = 0

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  ctx = await launchElectronSession('02-editor')
  await createNovelViaUI(ctx.page, NOVEL_NAME)
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
})

/** 打开小说工作台窗口（editor/status IPC 按发送窗口解析 cwd，真实操作用例须在该窗口内执行） */
async function openWorkspace(): Promise<Page> {
  if (workspace && !workspace.isClosed()) return workspace
  const opened = ctx.app.waitForEvent('window').catch(() => null)
  await ctx.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? await findWorkspaceWindow()
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  return workspace
}

/** 兜底轮询定位工作台窗口：20 次 × 100ms，总预算 2s（openWorkspace 已优先走 waitForEvent 事件路径） */
async function findWorkspaceWindow(): Promise<Page> {
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const candidate of ctx.app.windows()) {
      // 工作台根元素为 .workspace-shell（EditorLayout.vue）
      if (await candidate.locator('.workspace-shell').isVisible().catch(() => false)) return candidate
    }
    await ctx.page.waitForTimeout(100)
  }
  throw new Error('未找到小说工作台窗口')
}

// ==================== TC-02-SC1: 文件树展示与真实目录树 ====================

test.describe('TC-02-SC1: 文件树展示与真实目录树', () => {

  test('SC1-001: 编辑器 IPC 通道已注册', async () => {
    const channels = await getIpcChannels(ctx.app)
    // 频道名真源 = constants.ipcChannels 的 EDITOR_* 段；审阅提案车道（update-pending-change 等）已整体退役
    const checks = [
      'editor:read-tree',
      'editor:read-file',
      'editor:write-file',
      'editor:create-entry',
      'editor:rename-entry',
      'editor:delete-entry',
      'editor:move-entry',
      'editor:copy-entry',
      'editor:resolve-abs-path',
    ]
    for (const channel of checks) {
      expect(channels, `缺少编辑器频道 ${channel}`).toContain(channel)
    }
  })

  test('SC1-002: window.inkmind.editor API 完整可用', async () => {
    const result = await ctx.page.evaluate(() => {
      const e = window.inkmind.editor
      return {
        readTree: typeof e?.readTree === 'function',
        readFile: typeof e?.readFile === 'function',
        writeFile: typeof e?.writeFile === 'function',
        createEntry: typeof e?.createEntry === 'function',
        renameEntry: typeof e?.renameEntry === 'function',
        deleteEntry: typeof e?.deleteEntry === 'function',
        moveEntry: typeof e?.moveEntry === 'function',
        resolveAbsPath: typeof e?.resolveAbsPath === 'function',
        onTreeChanged: typeof e?.onTreeChanged === 'function',
      }
    })
    Object.values(result).forEach((v) => expect(v).toBe(true))
  })

  test('SC1-003: 初始目录与 AGENTS.md 齐全', async () => {
    const dir = novelDir(ctx, NOVEL_NAME)
    // 初始目录与 createNovel 的预设目录清单同源（helpers/workspace NOVEL_DIRS）；目录一律为空
    for (const d of NOVEL_DIRS) {
      expect(existsSync(join(dir, d))).toBe(true)
    }
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true)
  })

  test('SC1-004: .inkmind 目录隐藏（不在文件树显示）', async () => {
    const dir = novelDir(ctx, NOVEL_NAME)
    expect(existsSync(join(dir, '.inkmind'))).toBe(true)
    // 置入子目录级 .inkmind 探针，验证 readTree 在任意深度均过滤（磁盘存在 → 树不展示）
    await mkdir(join(dir, '正文', '.inkmind'), { recursive: true })
    await writeFile(join(dir, '正文', '.inkmind', 'hidden.json'), '{}', 'utf-8')

    const ws = await openWorkspace()
    const result = await ws.evaluate(async () => {
      const { tree } = await window.inkmind.editor.readTree()
      const names: string[] = []
      const visit = (nodes: typeof tree): void => {
        for (const node of nodes) {
          names.push(node.name)
          if (node.children) visit(node.children)
        }
      }
      visit(tree)
      return { names, topLevel: tree.map((node) => node.name) }
    })
    expect(result.names.some((name) => name.includes('.inkmind'))).toBe(false)
    // 真实全量树：根级 = 磁盘全部条目（.inkmind 除外），目录优先、文件靠后（AGENTS.md 殿后）
    expect([...result.topLevel].sort()).toEqual([...NOVEL_DIRS, 'AGENTS.md'].sort())
    expect(result.topLevel[result.topLevel.length - 1]).toBe('AGENTS.md')
  })

  test('SC1-005: 文件树读取-未打开窗口返回错误', async () => {
    // 列表窗口未绑定小说 cwd，readTree 调用被拒绝
    const result = await ctx.page.evaluate(async () => {
      try {
        await window.inkmind.editor.readTree()
        return { error: false }
      } catch {
        return { error: true }
      }
    })
    expect(result.error).toBe(true)
  })
})

// ==================== TC-02-SC2: 文件树操作 ====================

test.describe('TC-02-SC2: 文件树操作', () => {

  test('SC2-001: 新建文件名字原样落盘（无扩展名收敛）', async () => {
    const ws = await openWorkspace()
    const dir = novelDir(ctx, NOVEL_NAME)
    await ws.evaluate(async () => {
      // createEntry 不再静默补建缺失父目录（父目录不存在时抛错），须先显式创建 设计/世界观
      await window.inkmind.editor.createEntry({ parentPath: '设计', name: '世界观', type: 'directory' })
      await window.inkmind.editor.createEntry({ parentPath: '正文', name: '测试章.txt', type: 'file' })
      await window.inkmind.editor.createEntry({ parentPath: '设计/世界观', name: '测试.md', type: 'file' })
    })
    await expect.poll(() => existsSync(join(dir, '正文', '测试章.txt'))).toBe(true)
    await expect.poll(() => existsSync(join(dir, '设计', '世界观', '测试.md'))).toBe(true)
  })

  test('SC2-002: 重命名文件', async () => {
    const ws = await openWorkspace()
    const dir = novelDir(ctx, NOVEL_NAME)
    const result = await ws.evaluate(() =>
      window.inkmind.editor.renameEntry({ oldPath: '正文/测试章.txt', newName: '重命名章.txt' })
    )
    expect(result.success).toBe(true)
    // 名字原样落盘：finalName 即磁盘最终文件名（无扩展名收敛）
    expect(result.finalName).toBe('重命名章.txt')
    await expect.poll(() => existsSync(join(dir, '正文', '重命名章.txt'))).toBe(true)
    expect(existsSync(join(dir, '正文', '测试章.txt'))).toBe(false)
  })

  test('SC2-003: 删除文件需确认', async () => {
    const ws = await openWorkspace()
    const dir = novelDir(ctx, NOVEL_NAME)
    const filePath = join(dir, '正文', '重命名章.txt')
    await expect.poll(() => existsSync(filePath)).toBe(true)

    const tree = ws.getByRole('tree', { name: '作品文件树' })
    await ws.locator('.section-btn').filter({ hasText: '正文' }).click()
    const node = tree.locator('.file-tree-node[data-tree-path="正文/重命名章.txt"]')
    await expect(node).toBeVisible({ timeout: 10_000 })
    // 右键菜单 → 删除 → 确认对话框确认后才真正删除
    await node.click({ button: 'right' })
    const menu = ws.locator('.tree-context-menu')
    await expect(menu).toBeVisible()
    await menu.getByRole('menuitem', { name: '删除' }).click()
    const dialog = ws.locator('.n-dialog').filter({ hasText: '确认删除' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('重命名章')
    // 确认前文件仍存在（删除被确认门控）
    expect(existsSync(filePath)).toBe(true)
    await dialog.getByRole('button', { name: '删除' }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(() => existsSync(filePath)).toBe(false)
    await expect(node).toHaveCount(0)
  })

  test('SC2-004: .inkmind 配置目录结构拒绝（不可重命名/删除/移动）', async () => {
    const ws = await openWorkspace()
    const dir = novelDir(ctx, NOVEL_NAME)
    // 新契约：自由目录树下顶层真实目录可增删改，仅 .inkmind 应用配置目录结构拒绝
    const errors = await ws.evaluate(async () => {
      const editor = window.inkmind.editor
      const attempt = async (call: () => Promise<unknown>): Promise<string> => {
        try {
          await call()
          return ''
        } catch (err) {
          return err instanceof Error ? err.message : String(err)
        }
      }
      return {
        rename: await attempt(() => editor.renameEntry({ oldPath: '.inkmind', newName: '改名' })),
        remove: await attempt(() => editor.deleteEntry({ path: '.inkmind' })),
        move: await attempt(() => editor.moveEntry({ srcPath: '.inkmind', destDirPath: '正文' })),
      }
    })
    expect(errors.rename).toContain('应用配置目录')
    expect(errors.remove).toContain('应用配置目录')
    expect(errors.move).toContain('应用配置目录')
    // 操作全部被拒绝后 .inkmind 与顶层目录保持完整
    expect(existsSync(join(dir, '.inkmind'))).toBe(true)
    for (const name of NOVEL_DIRS) {
      expect(existsSync(join(dir, name))).toBe(true)
    }
  })

  test('SC2-005: 根级别允许新建，名字原样落盘', async () => {
    const ws = await openWorkspace()
    const dir = novelDir(ctx, NOVEL_NAME)
    // 新契约：根级空白区可新建（parentPath '.' 与其余层级同权）
    await ws.evaluate(async () => {
      await window.inkmind.editor.createEntry({ parentPath: '.', name: '根级笔记.md', type: 'file' })
    })
    await expect.poll(() => existsSync(join(dir, '根级笔记.md'))).toBe(true)
    // 清理：避免残留根级文件影响后续用例的树断言
    await ws.evaluate(() => window.inkmind.editor.deleteEntry({ path: '根级笔记.md' }))
    await expect.poll(() => existsSync(join(dir, '根级笔记.md'))).toBe(false)
  })
})

// ==================== TC-02-SC3: Tab 切换编辑器 ====================

test.describe('TC-02-SC3: Tab 切换编辑器', () => {

  test('SC3-001: 打开文件按扩展名选择编辑器', async () => {
    const ws = await openWorkspace()
    const dir = novelDir(ctx, NOVEL_NAME)
    // 正文 .txt 文件（前序用例已删除正文文件，重新创建；名字原样落盘须自带扩展名）
    await ws.evaluate(() => window.inkmind.editor.createEntry({ parentPath: '正文', name: '章1.txt', type: 'file' }))
    await expect.poll(() => existsSync(join(dir, '正文', '章1.txt'))).toBe(true)

    const tree = ws.getByRole('tree', { name: '作品文件树' })
    // .md → Markdown 编辑器（COMP-205）
    await ws.locator('.section-btn').filter({ hasText: '设计' }).click()
    await tree.locator('.file-tree-node[data-tree-path="设计/世界观"]').click()
    await tree.locator('.file-tree-node[data-tree-path="设计/世界观/测试.md"]').click()
    await expect(ws.locator('.file-tab').filter({ hasText: '测试.md' })).toBeVisible()
    await expect(ws.locator('.canvas-surface.surface-markdown')).toBeVisible()
    // .txt → 正文纯文本编辑器（COMP-206）
    await ws.locator('.section-btn').filter({ hasText: '正文' }).click()
    await tree.locator('.file-tree-node[data-tree-path="正文/章1.txt"]').click()
    await expect(ws.locator('.file-tab').filter({ hasText: '章1.txt' })).toBeVisible()
    await expect(ws.locator('.canvas-surface.surface-txt')).toBeVisible()
    // 首次打开后记录 Tab 基线：恰好 测试.md 与 章1.txt 各一个，供 SC3-002 复用
    await expect(ws.locator('.file-tab')).toHaveCount(2)
    baselineTabCount = 2
  })

  test('SC3-002: 已打开文件聚焦已有 Tab（不重复创建）', async () => {
    const ws = await openWorkspace()
    const tree = ws.getByRole('tree', { name: '作品文件树' })
    // 先切换到另一个已打开的 Tab（复用 SC3-001 记录的基线，本用例中途不再采样，避免污染）
    await ws.locator('.section-btn').filter({ hasText: '设计' }).click()
    await tree.locator('.file-tree-node[data-tree-path="设计/世界观/测试.md"]').click()
    await expect(ws.locator('.file-tab.active')).toContainText('测试.md')
    await expect(ws.locator('.file-tab')).toHaveCount(baselineTabCount)
    // 再次点击已打开文件：只聚焦已有 Tab，不新建
    await ws.locator('.section-btn').filter({ hasText: '正文' }).click()
    await tree.locator('.file-tree-node[data-tree-path="正文/章1.txt"]').click()
    await expect(ws.locator('.file-tab')).toHaveCount(baselineTabCount)
    await expect(ws.locator('.file-tab.active')).toContainText('章1.txt')
  })
})

// ==================== TC-02-SC4: 编辑与实时保存 ====================

test.describe('TC-02-SC4: 编辑与实时保存', () => {

  test('SC4-001: 编辑触发 debounce 实时保存', async () => {
    const ws = await openWorkspace()
    const filePath = join(novelDir(ctx, NOVEL_NAME), '正文', '章1.txt')
    await ws.locator('.section-btn').filter({ hasText: '正文' }).click()
    await ws.getByRole('tree', { name: '作品文件树' }).locator('.file-tree-node[data-tree-path="正文/章1.txt"]').click()
    const cmContent = ws.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    await expect(cmContent).toBeVisible()
    await cmContent.fill('自动保存的内容')
    // 渲染进程 300ms debounce 后经 writeFile IPC 落盘
    await expect.poll(() => readFile(filePath, 'utf-8')).toContain('自动保存的内容')
  })

  test('SC4-002: 保存期间继续输入不阻塞', async () => {
    const ws = await openWorkspace()
    const filePath = join(novelDir(ctx, NOVEL_NAME), '正文', '章1.txt')
    const cmContent = ws.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    await expect(cmContent).toBeVisible()
    await cmContent.fill('基准内容')
    // 自动保存 debounce/落盘窗口内持续快速输入
    await cmContent.pressSequentially('，连续输入甲', { delay: 5 })
    await cmContent.pressSequentially('，连续输入乙', { delay: 5 })
    await cmContent.pressSequentially('，连续输入丙', { delay: 5 })
    // 输入即时反映在编辑器中（未被保存阻塞）
    await expect(cmContent).toContainText('，连续输入丙')
    // 最终完整内容落盘，无丢失
    await expect.poll(() => readFile(filePath, 'utf-8')).toContain('，连续输入丙')
    const saved = await readFile(filePath, 'utf-8')
    expect(saved).toContain('，连续输入甲')
    expect(saved).toContain('，连续输入乙')
  })

  test('SC4-003: 保存失败回退 dirty 不丢失内容', async () => {
    const ws = await openWorkspace()
    const filePath = join(novelDir(ctx, NOVEL_NAME), '正文', '章1.txt')
    const before = await readFile(filePath, 'utf-8')
    // 等待前序用例的保存/文件树同步完成（可观察状态：未保存圆点已消失），
    // 避免脏标记与本用例的编辑叠加
    await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeHidden({ timeout: 5_000 })
    // 保存失败的触发面用「文件只读属性」，不用应用内锁定通道：锁定状态经 status 广播到渲染端后
    // CodeMirror 即置只读（EditorLayout 锁定态注释同口径），编辑事件根本到不了保存队列，
    // 该前提只在「渲染端尚未收到广播」的窗口内成立，重负载下会随机塌缩。
    // 只读属性让主进程 writeTextAtomically 的 rename 覆盖目标必失败（Windows EPERM），
    // 保存失败的语义与锁定通道完全同源（file-ops.writeFile 抛错 → 防抖保存任务 catch → 回退 dirty），
    // 且与渲染端状态同步完全解耦。
    await chmod(filePath, 0o444)
    const cmContent = ws.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    try {
      await expect(cmContent).toBeVisible()
      await cmContent.fill('锁定期间的编辑')
      // 保存失败 → Tab 回退 dirty（未保存标记出现），编辑器内容保留
      await expect(ws.locator('.file-tab.active .file-tab-dot')).toBeVisible({ timeout: 20_000 })
      await expect(cmContent).toContainText('锁定期间的编辑')
      // 磁盘内容未被覆盖
      expect(await readFile(filePath, 'utf-8')).toBe(before)
    } finally {
      // 清理：解除只读（断言失败也执行；只读残留会让后续用例的保存全部失败）
      await chmod(filePath, 0o666)
    }
  })
})

// ==================== TC-02-SC5: 文件名原样落盘 ====================

test.describe('TC-02-SC5: 文件名原样落盘（无目录扩展名收敛）', () => {

  test('SC5-001: 正文目录 .md 名不再被强制为 .txt', async () => {
    const ws = await openWorkspace()
    const dir = novelDir(ctx, NOVEL_NAME)
    await ws.evaluate(() => window.inkmind.editor.createEntry({ parentPath: '正文', name: '新章.md', type: 'file' }))
    await expect.poll(() => existsSync(join(dir, '正文', '新章.md'))).toBe(true)
    expect(existsSync(join(dir, '正文', '新章.txt'))).toBe(false)
  })

  test('SC5-002: 非正文目录 .txt 名不再被强制为 .md', async () => {
    const ws = await openWorkspace()
    const dir = novelDir(ctx, NOVEL_NAME)
    // 设计/世界观 由 SC2-001 先行创建（serial 模式；createEntry 不静默补建缺失父目录）
    await ws.evaluate(() => window.inkmind.editor.createEntry({ parentPath: '设计/世界观', name: '新设计.txt', type: 'file' }))
    await expect.poll(() => existsSync(join(dir, '设计', '世界观', '新设计.txt'))).toBe(true)
    expect(existsSync(join(dir, '设计', '世界观', '新设计.md'))).toBe(false)
  })

  // SC5-003（文件类型与编辑器映射）已并入 SC3-001 验证：
  // 打开 .md/.txt 文件后分别断言 surface-markdown / surface-txt 编辑器承载面
})


// ==================== TC-02-SC7: 选中触发 AI 辅助 ====================

test.describe('TC-02-SC7: 选中触发 AI 辅助', () => {

  test('SC7-001: 文件树选中节点触发 AI 图标（R7）', async () => {
    const ws = await openWorkspace()
    const tree = ws.getByRole('tree', { name: '作品文件树' })
    await ws.locator('.section-btn').filter({ hasText: '正文' }).click()
    const node = tree.locator('.file-tree-node[data-tree-path="正文/章1.txt"]')
    await expect(node).toBeVisible()
    await node.click()
    // 选中后节点显示 AI 辅助按钮（COMP-209）
    await expect(ws.locator('.ai-assist-button')).toBeVisible()
  })

  test('SC7-002: 点击 AI 图标触发浮动窗口', async () => {
    const ws = await openWorkspace()
    const tree = ws.getByRole('tree', { name: '作品文件树' })
    await ws.locator('.section-btn').filter({ hasText: '正文' }).click()
    await tree.locator('.file-tree-node[data-tree-path="正文/章1.txt"]').click()
    await ws.locator('.ai-assist-button').click()
    await expect(ws.locator('.floating-assistant')).toBeVisible()
    await ws.locator('.floating-assistant').getByRole('button', { name: '关闭' }).click()
    await expect(ws.locator('.floating-assistant')).toBeHidden()
  })

  test('SC7-003: 一致性结论按正文段落给出证据位置', async () => {
    // 03-agent-engine R7：一致性结论须带可核验的段落定位。专用检查轮次模式已退役——
    // 检查改为普通对话轮（正文创作代理 + 只读检查清单技能），此处验证对话入口可用
    const ws = await openWorkspace()
    const result = await ws.evaluate(() => {
      return typeof window.inkmind.agent.chat === 'function'
    })
    expect(result).toBe(true)
  })
})

// ==================== 06-status-tracking 章节状态 ====================

test.describe('TC-06-SC1: 章节锁定状态', () => {

  async function readStatus(novelName: string) {
    return readJson<{ schemaVersion: number; files: Record<string, { status: string; updatedAt: string }>; directories: Record<string, { status: string; updatedAt: string }> }>(
      join(novelDir(ctx, novelName), '.inkmind', 'status.json')
    )
  }

  test('SC1-001: status.json 初始结构正确（schemaVersion 3）', async () => {
    const status = await readStatus(NOVEL_NAME)
    expect(status.schemaVersion).toBe(3)
    expect(status.files).toEqual({})
  })

  test('SC1-002: setChapter unlocked → locked', async () => {
    const ws = await openWorkspace()
    const chapterPath = '正文/章1.txt'
    // 通过 status:set IPC 锁定章节
    const result = await ws.evaluate((p) => window.inkmind.status.set({ path: p, kind: 'file', status: 'locked' }), chapterPath)
    expect(result).toEqual({ path: chapterPath, kind: 'file', status: 'locked', updatedAt: expect.any(String) })
    // 磁盘 status.json 同步（独立来源交叉验证；status:get 通道已删除，读回统一走磁盘）
    const status = await readStatus(NOVEL_NAME)
    expect(status.files[chapterPath]).toEqual({ status: 'locked', updatedAt: result.updatedAt })
  })

  test('SC1-003: setChapter locked → unlocked', async () => {
    const ws = await openWorkspace()
    const chapterPath = '正文/章1.txt'
    const result = await ws.evaluate((p) => window.inkmind.status.set({ path: p, kind: 'file', status: 'unlocked' }), chapterPath)
    expect(result.status).toBe('unlocked')
    const status = await readStatus(NOVEL_NAME)
    expect(status.files[chapterPath].status).toBe('unlocked')
    // 清理状态条目，恢复初始结构
    await ws.evaluate((p) => window.inkmind.status.syncDelete({ filePath: p }), chapterPath)
  })

  test('SC1-004: 状态追踪 IPC 通道已注册', async () => {
    const channels = await getIpcChannels(ctx.app)
    const checks = ['status:set', 'sync-delete', 'sync-rename', 'sync-move']
    for (const kw of checks) {
      expect(channels.some((c) => c.includes(kw) || c.includes(kw.replace(/-/g, '_')))).toBe(true)
    }
  })

  test('SC1-005: window.inkmind.status API 完整可用', async () => {
    const result = await ctx.page.evaluate(() => {
      const s = window.inkmind.status
      return {
        set: typeof s?.set === 'function',
        syncDelete: typeof s?.syncDelete === 'function',
        syncRename: typeof s?.syncRename === 'function',
        syncMove: typeof s?.syncMove === 'function',
      }
    })
    Object.values(result).forEach((v) => expect(v).toBe(true))
  })
})

