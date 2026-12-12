/**
 * 专项 E2E：工作区操作类 IPC 闭环（外部文件上下文 / 批量放弃提案 / 章节状态迁移 / 流水线删除）。
 *
 * 覆盖：
 *   W1 workspace:pick-external-files —— 上下文栏「外部文件」入口（主进程对话框桩）：
 *      合格文件 chip 进入文件范围栏，超过 10MB 上限的文件被 size_exceed 跳过并弹告警。
 *   W1b workspace:pick-external-files 的 directories 档 —— 上下文栏「外部文件夹」入口：
 *      一枚 chip 就是整个目录（内层文件不进清单），授权票据按目录子树签发成功。
 *   W2 editor:reject-pending-changes-batch —— 待确认队列「全部放弃」气泡二次确认：
 *      队列清空、提案持久化文件移除、目标文件原内容保持不变。
 *   W3 editor:move-entry + status:set/sync-rename/sync-move —— 章节锁定 → 重命名 →
 *      锁定拖拽被拦截 → 解锁后跨目录移动 → 新路径重新锁定，status.json 键随每次操作同步迁移。
 *   W4 pipeline:delete —— 模板创建的流水线经气泡确认删除：卡片消失、持久化定义文件移除。
 *   W5 外部小说导入快捷入口（直接导入：零确认零对话轮）—— 文件/目录双入口选稿累积、
 *      「确定导入」秒级置备（占位建书 + 收编三层目录）后后台无人值守跑完归档流水线、
 *      末尾产出对比审查报告、书名启发式回写建书；本环境无模型 → architect 降级空决策；
 *      挂载/直启通道伪造路径 fail-closed。
 *   W5b 导入快捷区失败车道 —— 选择期 skipped（超限/不可读）中文警示；不可解码原稿提交拒绝不建书。
 *
 * 提案夹具口径与 version-history.spec.ts 一致：磁盘种子提案（UUID id + diff 全字段），
 * 打开工作台时由 restoreFromDisk 恢复进内存队列，不依赖模型链路，保证 W2 确定性。
 * 渲染进程 console.error / pageerror 全程审计（closeElectronSession 统一断言）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { closeElectronSession, launchElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, readJson, novelDir as resolveNovelDir, importViaHeader } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

let session: ElectronSession
let workspace: Page

const novelName = '工作区操作闭环'

// 与 src/main/ipc/workspace.ts 的 MAX_FILE_SIZE 同源（10MB）：超限文件走 size_exceed 跳过分支
const EXTERNAL_MAX_FILE_SIZE = 10 * 1024 * 1024

const ORIGINAL_A = '待弃甲原始内容：山雨欲来。'
const ORIGINAL_B = '待弃乙原始内容：风满楼。'

/** status.json 磁盘形状（src/main/fs/status-store.ts schemaVersion 2 二态模型） */
interface StatusFileShape {
  schemaVersion: number
  files: Record<string, { status: string; updatedAt: string }>
}

const novelDir = () => resolveNovelDir(session, novelName)
const statusFile = () => join(novelDir(), '.inkmind', 'status.json')
/** 提案目录已随审阅面整体退役：W2 反向断言它不再被创建 */
const proposalsDir = () => join(novelDir(), '.inkmind', 'proposals')
const pipelinesDir = () => join(novelDir(), '.inkmind', 'pipelines')

/** 打开工作台前种子：W3 的待锁定章节文件（W2 只读断言目标原稿，不预置任何提案） */
async function seedFixtures() {
  const cwd = novelDir()
  await mkdir(join(cwd, '正文'), { recursive: true })
  await writeFile(join(cwd, '正文', '待弃甲.txt'), ORIGINAL_A, 'utf-8')
  await writeFile(join(cwd, '正文', '待弃乙.txt'), ORIGINAL_B, 'utf-8')
  await writeFile(join(cwd, '正文', '状态章.txt'), '状态章初始内容。', 'utf-8')
}

async function openWorkspace() {
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  const opened = session.app.waitForEvent('window').catch(() => null)
  await card.getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows()[session.app.windows().length - 1]
  // 兜底路径校验：回退窗口不能是主页列表窗口，否则说明工作台窗口未打开
  if (workspace === session.page) throw new Error('工作台窗口未打开：waitForEvent 未触发且回退窗口为主页')
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
  // 右侧 AI 面板默认打开；W1 的文件范围栏在其中，未打开时显式打开
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.locator('.topbar-btn[title="AI 助手"]').click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
}

/** 读取 status.json 的 chapters 键迁移断言载荷：新键状态 + 旧键是否已移除（单次采样原子化，避免两次读盘间被并发写撕裂） */
async function statusMigration(nextKey: string, oldKey: string): Promise<string> {
  const { files } = await readJson<StatusFileShape>(statusFile())
  return JSON.stringify({ next: files[nextKey]?.status ?? null, oldGone: !(oldKey in files) })
}

async function listJsonFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  return (await readdir(dir)).filter(file => file.endsWith('.json'))
}

test.beforeAll(async () => {
  session = await launchElectronSession('workspace-ops')
  await createNovelViaUI(session.page, novelName)
  await seedFixtures()
  await openWorkspace()
})

test.afterAll(async () => {
  // beforeAll 失败时 session 可能未赋值：closeElectronSession 自身容忍 undefined
  await closeElectronSession(session)
})

test('W1 外部文件上下文：单文件口径只认第一项，超限文件不产生 chip 并告警', async () => {
  const externalDir = join(session.workspaceRoot, '外部素材')
  await mkdir(externalDir, { recursive: true })
  const noteFile = join(externalDir, '外部笔记.txt')
  const hugeFile = join(externalDir, '超大文件.txt')
  await writeFile(noteFile, '外部参考笔记内容', 'utf-8')
  // 超过 10MB 上限 1 字节：稳定触发 size_exceed 跳过分支
  await writeFile(hugeFile, Buffer.alloc(EXTERNAL_MAX_FILE_SIZE + 1, 0x61), 'utf-8')
  const scopeBar = workspace.locator('.chat-composer-scope')

  // 主进程对话框桩（smoke.spec.ts 口径）：保存原始实现引用，finally 恢复避免桩泄漏
  const stubDialog = (paths: string[]) => session.app.evaluate(({ dialog }, picked) => {
    const target = dialog as unknown as Record<string, unknown>
    if (target.__originalShowOpenDialog === undefined) {
      target.__originalShowOpenDialog = dialog.showOpenDialog
    }
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: picked })
  }, paths)

  try {
    // 契约一：单文件口径——宿主即便返回多项也只认第一项（多份文件静默挂进上下文用户看不见自己加了什么）
    await stubDialog([noteFile, hugeFile])
    await workspace.locator('.ink-scope-action[aria-label="添加外部文件"]').click()
    await expect(scopeBar.locator('.n-tag').filter({ hasText: '外部笔记.txt' })).toBeVisible({ timeout: 10_000 })
    await expect(scopeBar.locator('.n-tag').filter({ hasText: '超大文件.txt' })).toHaveCount(0)
    // 第二项根本没进过裁决，不产生跳过告警（告警只描述本次真正评估过的那一份）
    await expect(workspace.locator('.n-message').filter({ hasText: '已跳过' })).toHaveCount(0)

    // 契约二：被选中的那一份自身超限时，无 chip + 中文告警
    await stubDialog([hugeFile])
    await workspace.locator('.ink-scope-action[aria-label="添加外部文件"]').click()
    await expect(workspace.locator('.n-message').filter({ hasText: '所选文件过大，已跳过。' })).toBeVisible({ timeout: 10_000 })
    await expect(scopeBar.locator('.n-tag').filter({ hasText: '超大文件.txt' })).toHaveCount(0)
  } finally {
    await session.app.evaluate(({ dialog }) => {
      const target = dialog as unknown as Record<string, unknown>
      const original = target.__originalShowOpenDialog
      if (original) {
        dialog.showOpenDialog = original as typeof dialog.showOpenDialog
        delete target.__originalShowOpenDialog
      }
    })
  }
})

test('W1b 外部文件夹上下文：一枚 chip 就是整个目录，内层文件不进清单', async () => {
  const referenceDir = join(session.workspaceRoot, '参考稿')
  await mkdir(referenceDir, { recursive: true })
  await writeFile(join(referenceDir, '大纲.md'), '外部参考大纲', 'utf-8')
  await mkdir(join(referenceDir, '卷一'), { recursive: true })
  await writeFile(join(referenceDir, '卷一', '章纲.md'), '外部参考章纲', 'utf-8')
  const scopeBar = workspace.locator('.chat-composer-scope')

  const stubDialog = (paths: string[]) => session.app.evaluate(({ dialog }, picked) => {
    const target = dialog as unknown as Record<string, unknown>
    if (target.__originalShowOpenDialog === undefined) {
      target.__originalShowOpenDialog = dialog.showOpenDialog
    }
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: picked })
  }, paths)

  try {
    await stubDialog([referenceDir])
    await workspace.getByRole('button', { name: '添加外部文件夹' }).click()
    // 目录 chip 展示目录名，悬停提示是完整路径；内层文件不进清单
    const chip = scopeBar.locator('.n-tag').filter({ hasText: '参考稿' })
    await expect(chip).toBeVisible({ timeout: 10_000 })
    await expect(chip).toHaveCount(1)
    await expect(scopeBar.locator('.n-tag').filter({ hasText: '大纲.md' })).toHaveCount(0)
    await expect(scopeBar.locator('.n-tag').filter({ hasText: '章纲.md' })).toHaveCount(0)
    // 授权票据按目录子树签发成功：chip 上不出现「授权失败」类报错
    await expect(workspace.locator('.n-message').filter({ hasText: '文件范围授权失败' })).toHaveCount(0)
  } finally {
    await session.app.evaluate(({ dialog }) => {
      const target = dialog as unknown as Record<string, unknown>
      const original = target.__originalShowOpenDialog
      if (original) {
        dialog.showOpenDialog = original as typeof dialog.showOpenDialog
        delete target.__originalShowOpenDialog
      }
    })
  }
})

test('W2 写入一律直写：待确认改动面与提案目录整体退役，目标文件保持种子原文', async () => {
  // 写入一律直写：审阅队列、批量处置、提案持久化目录全部退役（file-proposal / proposal-commit 已删）。
  // 这条契约钉的是「旧面不再复活」——盘上不存在提案目录、界面上不存在待确认改动面板。
  await expect(workspace.locator('.pending-changes')).toHaveCount(0, { timeout: 10_000 })
  await expect(workspace.locator('.pending-item')).toHaveCount(0)
  await expect(workspace.locator('.diff-review')).toHaveCount(0)
  expect(existsSync(proposalsDir()), '提案目录不应再被创建').toBe(false)
  // 两份目标文件保持种子原文（直写不发生即内容不变）
  expect(await readFile(join(novelDir(), '正文', '待弃甲.txt'), 'utf-8')).toBe(ORIGINAL_A)
  expect(await readFile(join(novelDir(), '正文', '待弃乙.txt'), 'utf-8')).toBe(ORIGINAL_B)
})

test('W3 章节状态迁移：锁定 → 重命名 → 锁定拖拽拦截 → 解锁移动，status.json 键同步迁移', async () => {
  const sidebar = workspace.locator('.workspace-sidebar')
  // 种子文件写盘早于窗口打开，watchTree 可能未捕获：显式刷新文件树保证节点在场
  await sidebar.getByTitle('刷新').click()
  // 分区快捷导航 revealSection 恒置 expanded=true（幂等，不受当前展开态影响）
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
  const chapterNode = workspace.locator('.file-tree-node[data-tree-path="正文/状态章.txt"]')
  await expect(chapterNode).toBeVisible({ timeout: 10_000 })
  const menu = workspace.locator('.tree-context-menu')

  // 1) 锁定章节（status:set）：status.json 记录 locked，树节点显示锁标
  await chapterNode.click({ button: 'right' })
  await expect(menu).toBeVisible()
  // exact：避免子串命中「解除锁定」
  await menu.getByRole('menuitem', { name: '锁定', exact: true }).click()
  await expect.poll(
    async () => (await readJson<StatusFileShape>(statusFile())).files['正文/状态章.txt']?.status,
    { timeout: 10_000 },
  ).toBe('locked')
  await expect(chapterNode.locator('.file-lock')).toBeVisible({ timeout: 10_000 })

  // 2) 锁定语义（现行契约）：锁定条目禁止改名/删除——右键菜单两项禁用（title 提示解除方式），
  //    主进程 renameEntry 同样以 lockViolation('move') 拒绝（UI 禁用与执法同源）
  await chapterNode.click({ button: 'right' })
  await expect(menu).toBeVisible()
  const renameItem = menu.getByRole('menuitem', { name: '重命名' })
  await expect(renameItem).toBeDisabled()
  await expect(renameItem).toHaveAttribute('title', '已锁定，请先解除锁定')
  await expect(menu.getByRole('menuitem', { name: '删除', exact: true })).toBeDisabled()

  // 3) 解除锁定后重命名（editor:rename-entry + status:sync-rename）：键迁移到新路径，
  //    显式 unlocked 态跟随迁移；随后在新路径重新锁定恢复拖拽拦截的前置
  await menu.getByRole('menuitem', { name: '解除锁定', exact: true }).click()
  await expect.poll(
    async () => (await readJson<StatusFileShape>(statusFile())).files['正文/状态章.txt']?.status,
    { timeout: 10_000 },
  ).toBe('unlocked')
  await chapterNode.click({ button: 'right' })
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '重命名' }).click()
  const renameDialog = workspace.locator('[role="dialog"]').filter({ hasText: '重命名' })
  await expect(renameDialog).toBeVisible()
  await renameDialog.locator('input').fill('状态章乙')
  await renameDialog.getByRole('button', { name: '确认' }).click()
  await expect(renameDialog).toBeHidden({ timeout: 10_000 })
  // 新契约：renameEntry 名字原样落盘（不再按目录收敛扩展名）；解除锁定后键迁移携带显式 unlocked 态
  await expect.poll(() => statusMigration('正文/状态章乙', '正文/状态章.txt'), { timeout: 10_000 })
    .toBe(JSON.stringify({ next: 'unlocked', oldGone: true }))
  await expect.poll(() => existsSync(join(novelDir(), '正文', '状态章乙')), { timeout: 10_000 }).toBe(true)

  // 4) 在新路径重新锁定，恢复「锁定拖拽拦截」的前置：锁定语义为「禁止修改」，磁盘路径迁移同属拦截范围
  //    （宿主 handleFileMove 的锁定守卫，中文警告 + 文件滞留原路径）
  const renamedNode = workspace.locator('.file-tree-node[data-tree-path="正文/状态章乙"]')
  await expect(renamedNode).toBeVisible({ timeout: 10_000 })
  await renamedNode.click({ button: 'right' })
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '锁定', exact: true }).click()
  await expect.poll(
    async () => (await readJson<StatusFileShape>(statusFile())).files['正文/状态章乙']?.status,
    { timeout: 10_000 },
  ).toBe('locked')
  const materialNode = workspace.locator('.file-tree-node[data-tree-path="资料库"]')
  await expect(materialNode).toBeVisible()
  await renamedNode.dragTo(materialNode)
  await expect(workspace.locator('.n-message').filter({ hasText: '已锁定，请先解除锁定后再移动' })).toBeVisible({ timeout: 10_000 })
  expect(existsSync(join(novelDir(), '资料库', '状态章乙'))).toBe(false)

  // 5) 解锁后跨目录拖拽移动（editor:move-entry + status:sync-move）：移动保持文件身份，
  //    状态键随路径迁移；随后在新路径重新锁定，验证锁定菜单的 status store 实时判定在迁移后仍可用
  await renamedNode.click({ button: 'right' })
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '解除锁定', exact: true }).click()
  await expect.poll(
    async () => (await readJson<StatusFileShape>(statusFile())).files['正文/状态章乙']?.status,
    { timeout: 10_000 },
  ).toBe('unlocked')
  await renamedNode.dragTo(materialNode)
  await expect.poll(() => existsSync(join(novelDir(), '资料库', '状态章乙')), { timeout: 15_000 }).toBe(true)
  expect(existsSync(join(novelDir(), '正文', '状态章乙'))).toBe(false)
  await expect.poll(() => statusMigration('资料库/状态章乙', '正文/状态章乙'), { timeout: 10_000 })
    .toBe(JSON.stringify({ next: 'unlocked', oldGone: true }))
  // 资料目录默认折叠：分区快捷导航 revealSection 恒置 expanded=true（幂等），展开后子节点才渲染
  await workspace.locator('.section-btn').filter({ hasText: '资料' }).click()
  const movedNode = workspace.locator('.file-tree-node[data-tree-path="资料库/状态章乙"]')
  await expect(movedNode).toBeVisible({ timeout: 10_000 })
  // 可锁范围限章纲/正文（isChapterNode）：移回正文再重锁，验证迁移后锁定菜单的
  // status store 实时判定与第二次状态键迁移仍可用
  const bodyDirNode = workspace.locator('.file-tree-node[data-tree-path="正文"]')
  await movedNode.dragTo(bodyDirNode)
  await expect.poll(() => existsSync(join(novelDir(), '正文', '状态章乙')), { timeout: 15_000 }).toBe(true)
  await expect.poll(() => statusMigration('正文/状态章乙', '资料库/状态章乙'), { timeout: 10_000 })
    .toBe(JSON.stringify({ next: 'unlocked', oldGone: true }))
  const backNode = workspace.locator('.file-tree-node[data-tree-path="正文/状态章乙"]')
  await expect(backNode).toBeVisible({ timeout: 10_000 })
  await backNode.click({ button: 'right' })
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '锁定', exact: true }).click()
  await expect.poll(
    async () => (await readJson<StatusFileShape>(statusFile())).files['正文/状态章乙']?.status,
    { timeout: 10_000 },
  ).toBe('locked')
})

test('W4 流水线删除：模板创建后经气泡确认移除，卡片与持久化文件同步消失', async () => {
  await workspace.locator('.topbar-btn[title="流水线"]').click()
  const panel = workspace.locator('section[aria-label="流水线工坊"]')
  await expect(panel).toBeVisible({ timeout: 5_000 })

  // 从模板创建（pipeline.spec.ts P-009 口径）
  await panel.getByRole('button', { name: '从模板创建' }).click()
  const picker = workspace.locator('[role="dialog"]').filter({ hasText: '从模板创建流水线' })
  await expect(picker).toBeVisible()
  await picker.locator('.template-card').first().click()
  await picker.getByRole('button', { name: '创建流水线' }).click()
  await expect(workspace.locator('.n-message').filter({ hasText: '已从模板创建' })).toBeVisible({ timeout: 10_000 })
  await expect(panel.locator('.pipeline-card').first()).toBeVisible({ timeout: 10_000 })
  // 持久化：.inkmind/pipelines/ 出现唯一定义文件（definition-store createPipeline 落盘）
  await expect.poll(async () => (await listJsonFiles(pipelinesDir())).length, { timeout: 10_000 }).toBe(1)

  // 删除：卡片红色垃圾桶按钮（纯图标）→ 气泡确认（naive zhCN 默认 positive-text「确认」）
  const card = panel.locator('.pipeline-card').first()
  await card.locator('.n-button--error-type').click()
  // 文案带目标名（同名多条流水线并存时可确认删的是哪条）；新创建的流水线名取自模板展示名
  const popconfirm = workspace.locator('.n-popconfirm').filter({ hasText: /删除流水线「.+」？/ })
  await expect(popconfirm).toBeVisible({ timeout: 5_000 })
  await popconfirm.getByRole('button', { name: '确认' }).click()

  await expect(workspace.locator('.n-message').filter({ hasText: '已删除流水线' })).toBeVisible({ timeout: 10_000 })
  await expect(panel.locator('.pipeline-card')).toHaveCount(0, { timeout: 10_000 })
  // 持久化定义文件被删除（definition-store deletePipeline → rm）
  await expect.poll(() => listJsonFiles(pipelinesDir()), { timeout: 10_000 }).toEqual([])

  await panel.getByRole('button', { name: '关闭流水线工坊' }).click()
  await expect(panel).toBeHidden({ timeout: 5_000 })
})

test('W5 外部小说导入：弹窗选稿「确定导入」= 往全局助手发一句等价指令（零确认卡；无模型时如实失败）', async () => {
  // 新口径：弹窗只做两件事——登记来源导入授权、把「请导入小说到当前软件，原稿：<路径>」送进全局助手对话。
  // 导入本体（建匿名书 / 全量复制 / 识别书名 / 搬运 / 归纳 / 收口）由模型在该轮对话里按技能流程完成。
  // 本用例环境无模型（未配任何供应商）：因此断言入口等价契约与「没有模型就如实失败、不建半成品书」，
  // 工具链真跑（import_novel → 写计划 → import_place → import_finish）在 global-assistant-panel.spec.ts
  // 的 mock 引擎用例里覆盖。
  test.setTimeout(180_000)
  const externalDir = join(session.workspaceRoot, '外部导入原稿')
  await mkdir(externalDir, { recursive: true })
  const sourceFile = join(externalDir, '导入原稿.txt')
  await writeFile(sourceFile, '书名：W5自动书名\n第一章 风起\n云涌。\n', 'utf-8')
  const sourceDir = join(externalDir, '整卷目录')
  await mkdir(sourceDir, { recursive: true })
  await writeFile(join(sourceDir, '第1章.txt'), '第一章 内容\n正文一段。\n', 'utf-8')

  const stubDialog = (paths: string[]) => session.app.evaluate(({ dialog }, targets) => {
    const d = dialog as unknown as Record<string, unknown>
    d.__originalShowOpenDialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: targets })
  }, paths)

  await session.page.bringToFront()
  try {
    const cardsBefore = await session.page.locator('.novel-card').count()
    await importViaHeader(session.page, 'external')
    // 弹窗选稿面：文件/目录双入口（Windows 混选不可靠，选稿分设两个原生对话框）；无档位单选
    const dialog = session.page.locator('[data-testid="import-dialog"]')
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('[data-testid="import-dialog-pick-files-btn"]')).toBeVisible()
    await expect(dialog.locator('[data-testid="import-dialog-pick-dirs-btn"]')).toBeVisible()
    await expect(dialog.locator('input[type="radio"]')).toHaveCount(0)

    // 单文件直选（files 模式）：chips 落一条
    await stubDialog([sourceFile])
    await dialog.locator('[data-testid="import-dialog-pick-files-btn"]').click()
    const sourceList = dialog.locator('[data-testid="import-dialog-source-list"]')
    await expect(sourceList.locator('.n-tag')).toHaveCount(1, { timeout: 15_000 })
    await expect(sourceList).toContainText('导入原稿.txt')
    // 目录整选（directories 模式）：累积去重进同一份源清单
    await stubDialog([sourceDir])
    await dialog.locator('[data-testid="import-dialog-pick-dirs-btn"]').click()
    await expect(sourceList.locator('.n-tag')).toHaveCount(2, { timeout: 15_000 })
    await expect(sourceList).toContainText('整卷目录')

    // 「确定导入」：弹窗收起（单次语义），对话里出现导入指令气泡，全程无确认卡
    await dialog.locator('[data-testid="import-dialog-submit-btn"]').click()
    await expect(dialog).toBeHidden({ timeout: 15_000 })
    const panel = session.page.locator('.ga-panel')
    if (!(await panel.isVisible().catch(() => false))) {
      await session.page.locator('.ga-fab').click()
      await expect(panel).toBeVisible()
    }
    const bubble = panel.locator('.chat-message.user').last()
    await expect(bubble).toContainText('导入', { timeout: 15_000 })
    await expect(bubble).toContainText('导入原稿.txt')
    await expect(bubble).toContainText('小说到当前软件')
    expect(await session.page.locator('.action-card').filter({ hasText: '导入' }).count()).toBe(0)

    // 无模型：本轮在对话里如实失败，且**不产生任何半成品书**（建书只在模型调用 import_novel 之后发生）
    await expect(panel.locator('.chat-message.assistant').last()).toContainText(/未绑定模型|导入未完成|失败/, { timeout: 60_000 })
    expect(await session.page.locator('.novel-card').count()).toBe(cardsBefore)

    // 主进程守卫：伪造相对路径经直接导入通道直调被 fail-closed 拒绝（渲染端输入视为可伪造）
    const rejectedStart = await session.page.evaluate(async () => {
      try {
        await window.inkmind.globalAssistant.startImport({ sources: ['正文/相对路径.txt'] })
        return null
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause)
      }
    })
    expect(rejectedStart).toContain('原稿路径无效')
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
})



test('W5b 导入弹窗失败车道：选择期跳过中文警示 + 无模型时零半成品书（授权登记先于发话）', async () => {
  // W5 覆盖入口等价与守卫；本用例补齐失败呈现两面：
  // ① pickExternalFiles 的 skipped（size_exceed/unreadable）在弹窗内映射为中文警示；
  // ② 确定导入只登记授权 + 发一句等价指令：没有模型接手时对话里如实失败，
  //    不建书、不落任何导入产物（建书只在模型调用 import_novel 之后发生）。
  const externalDir = join(session.workspaceRoot, '失败车道原稿')
  await mkdir(externalDir, { recursive: true })
  const validFile = join(externalDir, '合格稿.txt')
  const hugeFile = join(externalDir, '超限稿.txt')
  const missingFile = join(externalDir, '不存在稿.txt')
  await writeFile(validFile, '第一章 合格原稿。', 'utf-8')
  await writeFile(hugeFile, Buffer.alloc(EXTERNAL_MAX_FILE_SIZE + 1, 0x61))

  const stubDialog = (paths: string[]) => session.app.evaluate(({ dialog }, targets) => {
    const d = dialog as unknown as Record<string, unknown>
    d.__originalShowOpenDialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: targets })
  }, paths)

  await session.page.bringToFront()
  try {
    await stubDialog([validFile, hugeFile, missingFile])
    await importViaHeader(session.page, 'external')
    const dialog = session.page.locator('[data-testid="import-dialog"]')
    await expect(dialog).toBeVisible()
    await dialog.locator('[data-testid="import-dialog-pick-files-btn"]').click()
    const sourceList = dialog.locator('[data-testid="import-dialog-source-list"]')
    await expect(sourceList.locator('.n-tag')).toHaveCount(1)
    const skipNote = dialog.locator('[data-testid="import-dialog-skipped"]')
    await expect(skipNote).toContainText('跳过 2 项')
    await expect(skipNote).toContainText('单文件超限')
    await expect(skipNote).toContainText('不可读')
    // 移除 chips 后源清单清空（累积语义下单条移除只摘除该条目）
    await sourceList.locator('.n-tag__close').click()
    await expect(sourceList).toHaveCount(0)

    // 确定导入：弹窗收起 + 对话出现等价指令；无模型接手 → 列表不增书（零半成品）
    const cardsBefore = await session.page.locator('.novel-card').count()
    await stubDialog([validFile])
    await dialog.locator('[data-testid="import-dialog-pick-files-btn"]').click()
    await expect(sourceList.locator('.n-tag')).toHaveCount(1)
    await dialog.locator('[data-testid="import-dialog-submit-btn"]').click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    const panel = session.page.locator('.ga-panel')
    if (!(await panel.isVisible().catch(() => false))) {
      await session.page.locator('.ga-fab').click()
      await expect(panel).toBeVisible()
    }
    await expect(panel.locator('.chat-message.user').last()).toContainText('合格稿.txt', { timeout: 15_000 })
    await expect(panel.locator('.chat-message.assistant').last()).toContainText(/未绑定模型|导入未完成|失败/, { timeout: 60_000 })
    expect(await session.page.locator('.novel-card').count()).toBe(cardsBefore)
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
})
