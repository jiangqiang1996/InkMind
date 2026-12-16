/**
 * 01-workspace E2E 测试 - 小说列表/新建/打开/删除
 *
 * 覆盖设计用例: TC-01-SC1~SC4
 * 设计文档: designs/inkmind-2026-08-20/modules/01-workspace/
 * 分辨率: 2K (2560x1440) - 固定 PC 布局
 */

import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, navigateTo, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_DIRS, NOVEL_SETUP_TIMEOUT_MS, novelDir, readJson } from './helpers/workspace'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { readdir } from 'node:fs/promises'

let ctx: ElectronSession

// 本 spec 的每个用例都要经建书对话框走完整创建事务（主进程建目录树 + 写 config.json +
// 广播回列表重渲染）。默认 60s 预算在系统文件缓存冷或杀毒软件全量扫描刚写出的构建产物时
// 会被创建事务本身吃光（实测打包后首次跑满 60s），报出与契约无关的超时。故整体放宽到 120s。
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

test.beforeAll(async () => {
  ctx = await launchElectronSession('01-workspace')
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
})

// ==================== TC-01-SC1: 小说列表展示 ====================

test.describe('TC-01-SC1: 小说列表展示', () => {

  test('SC1-001: 初始空列表显示空状态', async () => {
    await ctx.page.waitForSelector('.novel-empty-state, .novel-list-grid', { timeout: 60_000 })
    expect(await ctx.page.locator('.novel-card').count()).toBe(0)
    await expect(ctx.page.locator('.novel-empty-state')).toBeVisible()
  })

  test('SC1-002: 创建小说后列表正确显示', async () => {
    await createNovelViaUI(ctx.page, '测试小说A')
    await expect(ctx.page.locator('.novel-card')).toHaveCount(1)
    await expect(ctx.page.locator('.novel-card').first()).toContainText('测试小说A')
  })

  test('SC1-003: 多小说列表按最近时间降序', async () => {
    // 依赖 SC1-002 创建的『测试小说A』（本文件为串行场景套件，共享同一会话状态）
    await expect(ctx.page.locator('.novel-card').filter({ hasText: '测试小说A' })).toHaveCount(1)
    for (const name of ['测试小说B', '测试小说C', '测试小说D']) {
      await createNovelViaUI(ctx.page, name)
    }
    await expect(ctx.page.locator('.novel-card')).toHaveCount(4)
    const texts = await ctx.page.locator('.novel-card').allTextContents()
    expect(texts[0]).toContain('测试小说D')
    expect(texts[1]).toContain('测试小说C')
    // 全序断言：排序键为 lastOpenedAt ?? createdAt（均未打开过即按创建时间），毫秒级 ISO 字符串，
    // 4 次 UI 创建间隔远超 1ms，B/A 的尾部位次同样钉死，兑现用例名的完整降序承诺
    expect(texts[2]).toContain('测试小说B')
    expect(texts[3]).toContain('测试小说A')
  })

  test('SC1-004: 小说记录与卡片都不承载篇幅类型（软件维度只有目录实况与作者指令）', async () => {
    // 篇幅不是软件维度：记录里不存篇幅字段，卡片只呈现书名/作者名/章正文计数/日期四类文字。
    // 「篇」是篇幅类文案唯一的汉字标记，卡片出现即说明分类标签回流
    const config = await readJson<{ novels: Array<Record<string, unknown> & { name: string }> }>(ctx.configFile)
    expect(config.novels.length).toBeGreaterThan(0)
    for (const record of config.novels) {
      expect(Object.keys(record)).not.toContain('type')
      expect(Object.keys(record)).not.toContain('novelType')
    }
    const cards = ctx.page.locator('.novel-card')
    const count = await cards.count()
    expect(count).toBeGreaterThan(0)
    for (let i = 0; i < count; i++) {
      expect(await cards.nth(i).textContent() || '').not.toContain('篇')
    }
  })

  test('SC1-005: 卡片显示章节进度', async () => {
    const text = await ctx.page.locator('.novel-card').first().textContent() || ''
    expect(text).toMatch(/\d+\s*章正文/)
  })

  test('SC1-006: 卡片显示「创建:」日期，未打开过不显示「上次打开:」', async () => {
    const text = await ctx.page.locator('.novel-card').first().textContent() || ''
    expect(text).toContain('创建:')
    expect(text).toMatch(/创建:\s*\d{4}[/-]\d{1,2}[/-]\d{1,2}/)
    // lastOpenedAt 为 null 时整项隐藏（NovelCard v-if），不得出现悬空标签
    expect(text).not.toContain('上次打开')
  })

})

// ==================== TC-01-SC2: 新建小说与目录初始化 ====================

test.describe('TC-01-SC2: 新建小说与目录初始化', () => {

  test('SC2-001: 初始目录结构固定（与篇幅无关，目录一律存在且为空）', async () => {
    await createNovelViaUI(ctx.page, '初始目录验证')
    const dir = novelDir(ctx, '初始目录验证')
    expect(existsSync(dir)).toBe(true)

    // 软件不按篇幅分支：初始目录清单恒定，卷纲等层一律建出
    for (const d of NOVEL_DIRS) {
      expect(existsSync(join(dir, d))).toBe(true)
    }
    // AGENTS.md
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true)
    // .inkmind 隐藏目录（status.json 初始化；meta.json 已随篇幅语义删除不再写）
    expect(existsSync(join(dir, '.inkmind'))).toBe(true)
    expect(existsSync(join(dir, '.inkmind', 'status.json'))).toBe(true)
    expect(existsSync(join(dir, '.inkmind', 'meta.json'))).toBe(false)
    // 新契约：初始目录仅空目录，无种子文件
    expect(existsSync(join(dir, '总纲', '00-总纲.md'))).toBe(false)
  })

  test('SC2-002: 建书对话框可选一套出厂流水线模板（模板不改变初始目录）', async () => {
    // 模板的唯一作用是快速初始化阶段序列（§10.1/§10.3）：模板内不含任何小说内容，
    // 也不据模板名决定目录结构。出厂模板在档位卡里齐备即契约兑现（档位卡：与样式样本一致的单选卡组）
    await ctx.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = ctx.page.getByRole('dialog', { name: '创建新作品' })
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill('模板建书目录验证')
    const group = dialog.getByTestId('novel-create-template-group')
    await expect(group).toBeVisible()
    // 模板候选在 @after-enter 后异步加载：等磁盘交付的模板齐备再断言。
    // 小说列表只展示小说项目/共用模板：剧本专属模板（短剧与剧本流水线）按作品类型过滤。
    const SCREENPLAY_TEMPLATE_IDS = [
      'template-short-drama-adapt', 'template-short-drama-original',
      'template-script-outline', 'template-script-writing', 'template-script-polish',
      'template-script-review', 'template-script-assets', 'template-script-continuity',
    ]
    const delivered = await ctx.page.evaluate(async () => (await window.inkmind.pipeline.templates()).templates)
    const novelTemplates = delivered.filter(template => !SCREENPLAY_TEMPLATE_IDS.includes(template.id))
    await expect(group.locator('.template-card')).toHaveCount(novelTemplates.length, { timeout: 10_000 })
    // 按档位名（strong）精确匹配：描述会互相引用档位名（如中短的说明含「单卷长篇」），
    // 整卡 hasText 会同时命中两张卡
    const named = (name: string) => group.locator('.template-card').filter({ has: ctx.page.locator('strong', { hasText: name }) })
    for (const name of ['长篇', '中短', '超短', '空白骨架']) {
      await expect(named(name)).toHaveCount(1)
    }
    const longForm = named('长篇')
    await longForm.click()
    await expect(longForm).toHaveAttribute('aria-checked', 'true')
    await dialog.getByRole('button', { name: '创建' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    await expect(ctx.page.locator('.novel-card').filter({ hasText: '模板建书目录验证' })).toBeVisible()
    // 选模板不改变初始目录清单：与不选模板时逐项同形
    const dir = novelDir(ctx, '模板建书目录验证')
    for (const d of NOVEL_DIRS) {
      expect(existsSync(join(dir, d))).toBe(true)
    }
    expect(existsSync(join(dir, '.inkmind', 'meta.json'))).toBe(false)
  })

  test('SC2-003: 空名称创建回落占位名（书名设计后移到工作台）', async () => {
    const before = await ctx.page.locator('.novel-card').count()
    await ctx.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = ctx.page.getByRole('dialog', { name: '创建新作品' })
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill('')
    await dialog.getByRole('button', { name: '创建' }).click()
    // 书号解耦：书名可选，空值落占位名（constants app.untitledNovelName 出厂值）并正常建书
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    await expect(ctx.page.locator('.novel-card')).toHaveCount(before + 1)
    await expect(ctx.page.locator('.novel-card').filter({ hasText: '未命名作品' })).toBeVisible()
  })

  test('SC2-004: 取消操作不创建', async () => {
    const before = await ctx.page.locator('.novel-card').count()
    await ctx.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = ctx.page.getByRole('dialog', { name: '创建新作品' })
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill('取消测试')
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden()
    expect(await ctx.page.locator('.novel-card').count()).toBe(before)
  })

  test('SC2-005: Esc 关闭对话框', async () => {
    const before = await ctx.page.locator('.novel-card').count()
    await ctx.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = ctx.page.getByRole('dialog', { name: '创建新作品' })
    await ctx.page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    expect(await ctx.page.locator('.novel-card').count()).toBe(before)
  })

  test('SC2-006: 同名小说允许共存（目录名=随机 ID 天然隔离）', async () => {
    await createNovelViaUI(ctx.page, '同名冲突')
    const before = await ctx.page.locator('.novel-card').count()
    await ctx.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = ctx.page.getByRole('dialog', { name: '创建新作品' })
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill('同名冲突')
    await dialog.getByRole('button', { name: '创建' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    // 两张同名卡片并存：副标题（作者名/创建日期）为区分面
    await expect(ctx.page.locator('.novel-card')).toHaveCount(before + 1)
    await expect(ctx.page.locator('.novel-card').filter({ hasText: '同名冲突' })).toHaveCount(2)
  })

  test('SC2-007: 名称输入限制为 50 字符', async () => {
    const before = await ctx.page.locator('.novel-card').count()
    await ctx.page.locator('.app-header').getByRole('button', { name: '新建小说' }).click()
    const dialog = ctx.page.getByRole('dialog', { name: '创建新作品' })
    const input = dialog.getByPlaceholder('可选，留空稍后在工作台命名')
    await input.fill('测'.repeat(60))
    await expect(input).toHaveValue('测'.repeat(50))
    await dialog.getByRole('button', { name: '创建' }).click()
    await expect(dialog).toBeHidden()
    await expect(ctx.page.locator('.novel-card')).toHaveCount(before + 1)
    await expect(ctx.page.locator('.novel-card').filter({ hasText: '测'.repeat(50) })).toBeVisible()
  })

  test('SC2-008: 记录文件含 createdAt/lastOpenedAt 且无 type/updatedAt', async () => {
    // 新契约：记录文件（config.json novels 数组）形状为
    // { id, name, path, createdAt, lastOpenedAt: string|null, chapterCount }，不再写 meta.json
    const novelName = '记录形状验证'
    await createNovelViaUI(ctx.page, novelName)
    const config = await readJson<{ novels: Array<Record<string, unknown> & { name: string }> }>(ctx.configFile)
    const record = config.novels.find(n => n.name === novelName)
    expect(record).toBeDefined()
    expect(typeof record!.createdAt).toBe('string')
    // 新建后从未打开：lastOpenedAt 为 null
    expect(record!.lastOpenedAt).toBeNull()
    expect('type' in record!).toBe(false)
    expect('updatedAt' in record!).toBe(false)
    // meta.json 不再落盘
    expect(existsSync(join(novelDir(ctx, novelName), '.inkmind', 'meta.json'))).toBe(false)
  })

  test('SC2-009: 目录名=随机 ID（nv- 前缀 16 hex），记录 path 与目录一致', async () => {
    const novelName = '随机目录验证'
    await createNovelViaUI(ctx.page, novelName)
    const dir = novelDir(ctx, novelName)
    // 书号解耦核心契约：目录名与展示名解耦，随机 ID 终身不变（方案 §2.1 格式）
    expect(basename(dir)).toMatch(/^nv-[0-9a-f]{16}$/)
    const config = await readJson<{ novels: Array<{ name: string; path: string; id: string }> }>(ctx.configFile)
    const record = config.novels.find(n => n.name === novelName)
    expect(record?.path).toBe(dir)
    expect(record?.id).toBe(basename(dir))
  })

  test('SC2-010: 同名两卡靠副标题作者名区分（卡片副标题断言）', async () => {
    // 建书对话框作者名留值：两本同名书副标题的作者名段不同，肉眼/断言均可分（方案 §7.3）
    await createNovelViaUI(ctx.page, '副标题区分', { author: '作者甲' })
    await createNovelViaUI(ctx.page, '副标题区分', { author: '作者乙' })
    const cards = ctx.page.locator('.novel-card').filter({ hasText: '副标题区分' })
    await expect(cards).toHaveCount(2)
    await expect(cards.nth(0).locator('[data-testid^="novel-card-subtitle-"]')).toContainText(/作者甲|作者乙/)
    const subtitles = await cards.locator('[data-testid^="novel-card-subtitle-"]').allTextContents()
    // 两卡副标题互异：同名书的唯一区分面不得塌缩为同一串
    expect(new Set(subtitles).size).toBe(2)
    expect(subtitles.join(' ')).toContain('作者甲')
    expect(subtitles.join(' ')).toContain('作者乙')
  })

  test('SC2-011: createNovel 的 author 参数落记录并显示在副标题', async () => {
    // AI 建书链路的 author 参数口径（方案 §2.7 create_novel author）：IPC 直调同入口
    const created = await ctx.page.evaluate(async () => await window.inkmind.workspace.createNovel({ name: '作者参数验证', author: '参数作者' }))
    expect((created as { novel?: { author?: string } }).novel?.author).toBe('参数作者')
    const card = ctx.page.locator('.novel-card').filter({ hasText: '作者参数验证' })
    await expect(card).toBeVisible()
    await expect(card.locator('[data-testid^="novel-card-subtitle-"]')).toContainText('参数作者')
  })
})

// ==================== TC-01-SC3: 打开与窗口隔离 ====================

test.describe('TC-01-SC3: 打开与窗口隔离', () => {

  test('SC3-001: 点击卡片触发打开操作', async () => {
    const novelName = '打开窗口验证'
    await createNovelViaUI(ctx.page, novelName)
    const card = ctx.page.locator('.novel-card').filter({ hasText: novelName })
    const opened = ctx.app.waitForEvent('window')
    await card.click()
    const workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible()

    const windowCount = await ctx.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().length
    )
    await card.click()
    // 「不新开窗口」是负向断言，必须给足固定观察窗口：重复打开走 IPC 异步链路（渲染端 open → 主进程聚焦），
    // expect.poll 首轮成功即结束，窗口构造慢于首次 evaluate 往返时断言恒真漏检回归
    //（与 09-pomodoro SC1-003「时间不变」负向断言同款固定窗口设计）
    await ctx.page.waitForTimeout(2_000)
    expect(await ctx.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().length
    )).toBe(windowCount)
    // 断言存在标题正确的工作台窗口，而非依赖 OS 级焦点（CI/无头环境焦点可能为 null）
    await expect.poll(() => ctx.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map(w => w.getTitle())
    )).toContain(`墨灵 - ${novelName}`)
  })

  test('SC3-002: 列表页保持打开（R6）', async () => {
    const novelName = '列表保持打开验证'
    await createNovelViaUI(ctx.page, novelName)
    const opened = ctx.app.waitForEvent('window')
    await ctx.page.locator('.novel-card').filter({ hasText: novelName }).click()
    await opened
    await ctx.page.waitForSelector('.novel-list-view')
    await expect(ctx.page.locator('.novel-list-grid')).toBeVisible()
  })

  test('SC3-003: 工作台面包屑内联重命名 → 列表卡片与窗口标题同步', async () => {
    // 书号解耦 §2.5/2.6：改名只动记录展示字段；列表订阅 novels-changed 刷新，窗口标题经 relock 更新
    const novelName = '面包屑改名验证'
    await createNovelViaUI(ctx.page, novelName)
    // 改名前反查目录（记录展示名改名后旧名不再可查；目录 ID 终身不变式在此取证）
    const dirBeforeRename = novelDir(ctx, novelName)
    const opened = ctx.app.waitForEvent('window')
    await ctx.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
    const workspace = await opened
    await expect(workspace.locator('.workspace-shell')).toBeVisible()
    await workspace.getByTestId('breadcrumb-novel-name').click()
    const input = workspace.getByTestId('breadcrumb-name-input')
    await expect(input).toBeVisible()
    await input.fill('改名后的书名')
    await input.press('Enter')
    await expect(workspace.getByTestId('breadcrumb-novel-name')).toHaveText('改名后的书名')
    // 列表卡片经广播同步：新名可见、旧名消失
    await expect(ctx.page.locator('.novel-card').filter({ hasText: '改名后的书名' })).toBeVisible({ timeout: 10_000 })
    await expect(ctx.page.locator('.novel-card').filter({ hasText: novelName })).toHaveCount(0)
    // 窗口标题经 updateNovelWindowTitle relock 更新
    await expect.poll(() => ctx.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map(w => w.getTitle())
    )).toContain('墨灵 - 改名后的书名')
    // 目录名不变（随机 ID 终身不变式）：记录 path 仍指向改名前目录
    const config = await readJson<{ novels: Array<{ name: string; path: string }> }>(ctx.configFile)
    const record = config.novels.find(n => n.name === '改名后的书名')
    expect(record?.path).toBe(dirBeforeRename)
  })
})

// ==================== TC-01-SC4: 删除小说 ====================

test.describe('TC-01-SC4: 删除小说', () => {

  test('SC4-001: 创建并验证小说存在', async () => {
    await createNovelViaUI(ctx.page, '删除验证小说')
    const hasNovel = await ctx.page.locator('.novel-card').filter({ hasText: '删除验证小说' }).count()
    expect(hasNovel).toBeGreaterThan(0)
    expect(existsSync(novelDir(ctx, '删除验证小说'))).toBe(true)
  })

  test('SC4-002: 删除小说-删除按钮阻止冒泡', async () => {
    const card = ctx.page.locator('.novel-card').filter({ hasText: '删除验证小说' }).first()
    const beforeCount = await ctx.page.locator('.novel-card').count()
    // 点击删除按钮不应触发卡片打开
    const deleteBtn = card.getByRole('button', { name: '删除', exact: true })
    await expect(deleteBtn).toBeVisible()
    await deleteBtn.click()
    // 应打开删除确认对话框而非工作空间窗口（用 visible 修饰符精确匹配删除对话框）
    await expect(ctx.page.locator('[role="dialog"]').filter({ hasText: '确认删除' }).first()).toBeVisible()
    await ctx.page.keyboard.press('Escape')
    expect(await ctx.page.locator('.novel-card').count()).toBe(beforeCount)
  })

  test('SC4-003: 删除小说-取消不产生副作用', async () => {
    const before = await ctx.page.locator('.novel-card').count()
    const card = ctx.page.locator('.novel-card').filter({ hasText: '删除验证小说' }).first()
    const deleteBtn = card.getByRole('button', { name: '删除', exact: true })
    await expect(deleteBtn).toBeVisible()
    await deleteBtn.click()
    // 精确匹配删除确认对话框（避免匹配到创建小说对话框）
    const deleteDialog = ctx.page.locator('[role="dialog"]').filter({ hasText: '确认删除' }).first()
    await expect(deleteDialog).toBeVisible()
    await deleteDialog.getByRole('button', { name: '取消' }).click()
    await expect(deleteDialog).toBeHidden()
    expect(await ctx.page.locator('.novel-card').count()).toBe(before)
  })
})

// ==================== 跨模块: 文件系统完整性 ====================

test.describe('TC-FS: 文件系统完整性', () => {
  // 全局工作空间根下允许存在系统目录：.inkmind（全局配置）、logs（文件日志）与 临时（全局助手
  // 临时文件落点，ensureWorkspaceStructure 幂等创建，dirNames.temp 同语义），均非小说目录。
  // 另有一个「非小说」目录同样住在工作空间根（profile 原生化之后随工作空间走）：
  //   profiles（dsh profile 引导产物：<DSH_HOME>/profiles/desktop），计数与逐目录断言须排除。
  //   attachments 是附件内容寻址存储的根（<DSH_HOME>/attachments/v1），同样不是小说目录。
  //   plugins 是 dsh 官方插件目录（<DSH_HOME>/plugins，用户放插件即装即用），也不是小说目录。
  const SYSTEM_DIRS: Record<string, true> = {
    '.inkmind': true,
    logs: true,
    '临时': true,
    profiles: true,
    attachments: true,
    plugins: true,
  }

  test('FS-001: 目录数量与列表一致', async () => {
    // 前置约束：会话独享临时 workspaceRoot，其中只允许存在小说目录与系统目录（.inkmind / logs）
    const entries = await readdir(ctx.workspaceRoot, { withFileTypes: true })
    const dirCount = entries.filter((e) => e.isDirectory() && !SYSTEM_DIRS[e.name]).length
    const cardCount = await ctx.page.locator('.novel-card').count()
    expect(dirCount).toBe(cardCount)
  })

  test('FS-002: 每个小说目录包含 AGENTS.md', async () => {
    const entries = await readdir(ctx.workspaceRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && !SYSTEM_DIRS[entry.name]) {
        expect(existsSync(join(ctx.workspaceRoot, entry.name, 'AGENTS.md'))).toBe(true)
      }
    }
  })

  test('FS-003: 每个小说目录包含 .inkmind/status.json 且不含 meta.json', async () => {
    const entries = await readdir(ctx.workspaceRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && !SYSTEM_DIRS[entry.name]) {
        expect(existsSync(join(ctx.workspaceRoot, entry.name, '.inkmind', 'status.json'))).toBe(true)
        expect(existsSync(join(ctx.workspaceRoot, entry.name, '.inkmind', 'meta.json'))).toBe(false)
      }
    }
  })

  test('FS-004: .inkmind 目录对用户隐藏（不在文件树显示）', async () => {
    // .inkmind 目录物理存在但文件树不展示（由主进程 readTree 过滤）
    const entries = await readdir(ctx.workspaceRoot, { withFileTypes: true })
    const firstNovel = entries.find((e) => e.isDirectory() && !SYSTEM_DIRS[e.name])
    expect(firstNovel, '前序测试应已创建小说目录').toBeDefined()
    expect(existsSync(join(ctx.workspaceRoot, firstNovel!.name, '.inkmind'))).toBe(true)

    // SC3 用例已打开工作台窗口且未关闭；复用该窗口验证文件树不显示 .inkmind
    let workspace: Page | undefined
    for (const w of ctx.app.windows()) {
      if (await w.locator('.workspace-shell').isVisible().catch(() => false)) {
        workspace = w
        break
      }
    }
    expect(workspace, '前序测试应已打开工作台窗口').toBeDefined()
    await expect(workspace!.locator('.tree-content')).toBeVisible()
    const treeNames = await workspace!.locator('.file-tree-name').allTextContents()
    expect(treeNames.length).toBeGreaterThan(0)
    expect(treeNames).not.toContain('.inkmind')
  })
})

// ==================== 路由切换 ====================

test.describe('TC-Cross: 路由切换', () => {

  test('Cross-001: PAGE-001 → PAGE-003 → PAGE-001', async () => {
    await navigateTo(ctx.page, '#/')
    await expect(ctx.page.locator('.novel-list-view')).toBeVisible()

    await navigateTo(ctx.page, '#/settings')
    await expect(ctx.page.locator('.settings-view, .settings-layout').first()).toBeVisible()

    await navigateTo(ctx.page, '#/')
    await expect(ctx.page.locator('.novel-list-view')).toBeVisible()
  })

  test('Cross-002: 路由切换不影响列表数据', async () => {
    await expect(ctx.page.locator('.novel-list-view')).toBeVisible()
    // worker 重启后工作区可能为空：自播种一部小说，保证断言有数据
    if ((await ctx.page.locator('.novel-card').count()) === 0) {
      await createNovelViaUI(ctx.page, '路由切换验证小说')
    }
    await expect.poll(async () => ctx.page.locator('.novel-card').count()).toBeGreaterThan(0)
    const before = await ctx.page.locator('.novel-card').count()
    await navigateTo(ctx.page, '#/settings')
    await navigateTo(ctx.page, '#/')
    await expect(ctx.page.locator('.novel-list-view')).toBeVisible()
    await expect.poll(async () => ctx.page.locator('.novel-card').count()).toBe(before)
  })

  test('Cross-003: hash 路由模式正确', async () => {
    await navigateTo(ctx.page, '#/settings')
    const hash = await ctx.page.evaluate(() => window.location.hash)
    expect(hash).toBe('#/settings')
  })
})
