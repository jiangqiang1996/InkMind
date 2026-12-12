/**
 * 书号解耦方案剩余 e2e 缺口（docs/书号解耦与代理作用域方案.md §2.5/§2.8/§7）：
 * 既有 01-workspace.spec.ts 已钉随机目录/占位名/同名共存/副标题区分/面包屑改名，本文件补：
 *   N1 封面作者名强制门禁：author 两级回退（单本→全局默认）皆空 → image:generate 拒绝并返回中文引导。
 *   N2 导出/导入传输口径：导出默认包名=展示书名、导入目录=新随机 ID、同名并存、manifest author 透传落记录。
 *   N3 单本作者名创建后可改：卡片副标题内联编辑落记录；空串提交=清除回落全局默认。
 *   N4 建书对话框作者名 placeholder 动态显示当前全局默认值（§7.2 镀金项）。
 *   N5 删除确认对话框展示完整目录路径（随机 ID 全局唯一，同名书防删错，§7.3）。
 *
 * 用例声明顺序即执行顺序（serial）：N1 必须在全局作者名被写入之前跑（门禁前提是两级皆空）。
 */
import { test, expect } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, projectRoot, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, importViaHeader, NOVEL_SETUP_TIMEOUT_MS, readJson } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let session: ElectronSession
/** 导出包落点（N2 导出与导入共用同一个 zip） */
let exportZipPath: string

interface NovelRecord { id: string; name: string; path: string; author?: string }
async function records(): Promise<NovelRecord[]> {
  const config = await readJson<{ novels: NovelRecord[] }>(session.configFile)
  return config.novels ?? []
}
async function recordByName(name: string, occurrence = 0): Promise<NovelRecord> {
  const matched = (await records()).filter(r => r.name === name)
  const record = matched[occurrence]
  if (!record) throw new Error(`未找到名为「${name}」的小说记录（第 ${occurrence + 1} 条）`)
  return record
}

/** mock 主进程 dialog：保存对话框捕获入参（defaultPath 断言用）并返回指定落点；打开对话框返回指定文件 */
async function mockDialogs(savePath: string | null, openPaths: string[]): Promise<void> {
  await session.app.evaluate(({ dialog }, args) => {
    const d = dialog as unknown as Record<string, unknown>
    d.__origSave ??= dialog.showSaveDialog
    d.__origOpen ??= dialog.showOpenDialog
    d.__capturedSaveOptions = null
    // showSaveDialogFor 挂父窗时签名为 (parent, options)，无父窗为 (options)：取最后一个对象参数
    dialog.showSaveDialog = ((...callArgs: unknown[]) => {
      d.__capturedSaveOptions = callArgs[callArgs.length - 1] ?? null
      return Promise.resolve(args.savePath
        ? { canceled: false, filePath: args.savePath }
        : { canceled: true, filePath: '' })
    }) as typeof dialog.showSaveDialog
    dialog.showOpenDialog = ((...callArgs: unknown[]) => {
      void callArgs
      return Promise.resolve(args.openPaths.length
        ? { canceled: false, filePaths: args.openPaths }
        : { canceled: true, filePaths: [] })
    }) as typeof dialog.showOpenDialog
  }, { savePath, openPaths })
}

async function restoreDialogs(): Promise<void> {
  await session.app.evaluate(({ dialog }) => {
    const d = dialog as unknown as Record<string, unknown>
    if (d.__origSave) { dialog.showSaveDialog = d.__origSave as typeof dialog.showSaveDialog; delete d.__origSave }
    if (d.__origOpen) { dialog.showOpenDialog = d.__origOpen as typeof dialog.showOpenDialog; delete d.__origOpen }
  })
}

async function capturedSaveOptions(): Promise<{ defaultPath?: string } | null> {
  return session.app.evaluate(({ dialog }) => {
    const d = dialog as unknown as Record<string, unknown>
    void dialog
    return (d.__capturedSaveOptions ?? null) as { defaultPath?: string } | null
  })
}

test.beforeAll(async () => {
  session = await launchElectronSession('novel-meta-transfer')
  exportZipPath = join(session.workspaceRoot, '..', `export-${Date.now()}.zip`)
})

test.afterAll(async () => {
  await restoreDialogs().catch(() => undefined)
  await closeElectronSession(session)
  // N2 导出包落在会话临时目录旁（workspaceRoot 的父目录 = mkdtemp 根），显式回收防跨运行累积
  await rm(exportZipPath, { force: true }).catch(() => undefined)
})

test('N1: 封面作者名强制门禁——单本与全局默认两级皆空时拒绝生成并返回中文引导', async () => {
  // 前提：会话全新（全局 defaultAuthorName 未设置），建书不带 author → getEffectiveNovelMeta 两级回退皆空
  const novelName = '门禁验证书'
  await createNovelViaUI(session.page, novelName)
  const novel = await recordByName(novelName)

  // 配置假图像供应商与默认模型：generateImages 内模型解析先行，门禁断言需要越过「未配置模型」分支
  const saved = await session.page.evaluate(async () => window.inkmind.image.providerSave({
    name: '门禁假供应商', api: 'openai-images', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key', models: [{ id: 'm1' }],
  }))
  expect(saved.success).toBe(true)
  const providerId = (saved as { id: string }).id
  const defaulted = await session.page.evaluate(async (id) => window.inkmind.image.saveDefault({ modelId: `${id}:m1` }), providerId)
  expect(defaulted.success).toBe(true)

  // 打开小说窗（image:generate 的窗口归属校验要求 sender 是该小说窗口）
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  const workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  try {
    const result = await workspace.evaluate(async (id) => window.inkmind.image.generate({
      novelId: id, prompt: '一张测试封面',
    }), novel.id)
    expect(result.success).toBe(false)
    if (result.success) return
    // 门禁文案与出厂真源逐字比对（defaults/constants.json imageGeneration.authorRequiredMessage）：
    // spec 侧不复制文案，改文案只动真源；假供应商地址不可达，若门禁失效错误会落在网络/SDK 文案上，据此可辨
    const constants = JSON.parse(readFileSync(join(projectRoot, 'defaults', 'constants.json'), 'utf-8')) as { imageGeneration: { authorRequiredMessage: string } }
    expect(result.reason).toBe(constants.imageGeneration.authorRequiredMessage)
  } finally {
    await workspace.close()
  }
})

test('N2: 导出包名=展示书名，导入目录=新随机 ID，同名并存且 author 透传落记录', async () => {
  const novelName = '传输口径书'
  await createNovelViaUI(session.page, novelName, { author: '传输作者' })
  const source = await recordByName(novelName)

  // 导出：卡片「导出」按钮走 UI 链路（store.exportNovel → WORKSPACE_EXPORT_NOVEL）
  await mockDialogs(exportZipPath, [])
  await session.page.locator(`[data-testid="export-novel-${source.id}"]`).click()
  await expect(session.page.locator('.n-message').filter({ hasText: '已导出到' })).toBeVisible({ timeout: 15_000 })
  expect(existsSync(exportZipPath)).toBe(true)
  // 保存对话框默认包名 = 消毒后的展示书名 + .zip（方案 §2.8，非随机目录 ID）
  const saveOptions = await capturedSaveOptions()
  expect(saveOptions?.defaultPath).toBe(`${novelName}.zip`)

  // 导入：头部「导入小说」按钮指向同一 zip → 目录=新随机 ID、书名照旧（同名直接放行，无派生后缀）
  await mockDialogs(null, [exportZipPath])
  await importViaHeader(session.page, 'package')
  await expect(session.page.locator('.n-message').filter({ hasText: `已导入小说：${novelName}` })).toBeVisible({ timeout: 15_000 })
  await expect(session.page.locator('.novel-card').filter({ hasText: novelName })).toHaveCount(2, { timeout: 10_000 })

  const all = (await records()).filter(r => r.name === novelName)
  expect(all).toHaveLength(2)
  const imported = all.find(r => r.id !== source.id)
  expect(imported).toBeDefined()
  if (!imported) return
  // 目录名 = 新随机 ID（nv- 前缀 16 hex），与源目录天然隔离
  expect(imported.id).toMatch(/^nv-[0-9a-f]{16}$/)
  expect(imported.id).not.toBe(source.id)
  expect(imported.path).toBe(join(session.workspaceRoot, imported.id))
  expect(existsSync(imported.path)).toBe(true)
  // manifest novel.author 透传落记录（§2.8），卡片副标题可见
  expect(imported.author).toBe('传输作者')
  await expect(session.page.locator(`[data-testid="novel-card-subtitle-${imported.id}"]`)).toContainText('传输作者')
  await restoreDialogs()
})

test('N3: 单本作者名内联编辑落记录，空串清除回落全局默认', async () => {
  const novelName = '作者编辑书'
  await createNovelViaUI(session.page, novelName, { author: '初始作者' })
  const novel = await recordByName(novelName)

  // 改名：副标题作者名段点击进入编辑态
  const authorSpan = session.page.locator(`[data-testid="novel-card-author-${novel.id}"]`)
  await expect(authorSpan).toHaveText('初始作者')
  await authorSpan.click()
  const authorInput = session.page.locator(`[data-testid="edit-author-input-${novel.id}"]`)
  await expect(authorInput).toBeVisible()
  await authorInput.fill('修改作者')
  await authorInput.press('Enter')
  await expect(session.page.locator(`[data-testid="novel-card-author-${novel.id}"]`)).toHaveText('修改作者', { timeout: 10_000 })
  expect((await recordByName(novelName)).author).toBe('修改作者')

  // 设全局默认作者名后清除单本值：单本 author 空 → 副标题回落全局默认（§7.1 两级回退）。
  // fallbackAuthor 是 NovelListView 挂载期一次性预读（image.authorGet），中途改全局默认
  // 需重载列表页才进卡片回退链——重载后断言即钉住「清除回落全局默认」的展示口径
  const savedAuthor = await session.page.evaluate(async () => window.inkmind.image.authorSave({ authorName: '全局默认作者' }))
  expect(savedAuthor.success).toBe(true)
  await session.page.locator(`[data-testid="novel-card-author-${novel.id}"]`).click()
  const clearInput = session.page.locator(`[data-testid="edit-author-input-${novel.id}"]`)
  await expect(clearInput).toBeVisible()
  await clearInput.fill('')
  await clearInput.press('Enter')
  // 清除落记录先行确认（广播刷新后单本 author 已空，副标题暂显幽灵入口）
  await expect.poll(async () => (await recordByName(novelName)).author ?? '').toBe('', { timeout: 10_000 })
  await session.page.reload()
  await session.page.waitForSelector('.novel-list-view')
  await expect(session.page.locator(`[data-testid="novel-card-subtitle-${novel.id}"]`)).toContainText('全局默认作者', { timeout: 15_000 })
  const cleared = await recordByName(novelName)
  expect(cleared.author ?? '').toBe('')
})

test('N4: 建书对话框作者名 placeholder 动态显示当前全局默认值', async () => {
  // N3 已把全局默认作者名写为「全局默认作者」（image.authorGet 预读链路）
  await session.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
  const dialog = session.page.getByRole('dialog', { name: '创建新小说' })
  await expect(dialog).toBeVisible()
  const authorField = dialog.getByPlaceholder(/^可选，留空将使用全局默认作者名/)
  await expect(authorField).toHaveAttribute('placeholder', '可选，留空将使用全局默认作者名「全局默认作者」')
  await session.page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('N5: 删除确认对话框展示完整目录路径（随机 ID 目录，同名书防删错）', async () => {
  // N2 已有两张同名卡：路径行是两卡唯一的删除区分面
  const novelName = '传输口径书'
  const card = session.page.locator('.novel-card').filter({ hasText: novelName }).first()
  await card.getByRole('button', { name: '删除' }).click()
  const dialog = session.page.locator('[role="dialog"]').filter({ hasText: '确认删除' }).first()
  await expect(dialog).toBeVisible()
  const pathText = (await dialog.locator('.delete-confirm-path').textContent()) ?? ''
  // 完整路径 = 工作空间根下的随机 ID 目录（与某一条记录精确对应）
  const all = (await records()).filter(r => r.name === novelName)
  expect(all.some(r => r.path === pathText.trim())).toBe(true)
  expect(pathText).toContain('nv-')
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
  await expect(session.page.locator('.novel-card').filter({ hasText: novelName })).toHaveCount(2)
})
