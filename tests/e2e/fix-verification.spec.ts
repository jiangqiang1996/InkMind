/**
 * 针对本轮修复的专项 E2E：编程断言 + 视口截图。
 * 覆盖：
 *   V1 右侧面板：输入框上方无快捷按钮（quick-commands 不存在）
 *   V2 输入框上方有 工作空间/外部文件 按钮（scope-bar）
 *   V3 "AI 助手" 标题单行不换行
 *   V4 面板拖宽 + 持久化（localStorage 复用）
 *   V5 编辑器行号槽存在；500 字里程碑行有 ◆ 标记
 *   V6 选区后出现 SelectionAIBar，按钮来自动态配置（默认 润色/扩写/缩句/重写/续写/强化钩子/植入伏笔/仿写改写 + ⚡润色重写）
 *   V7 右键菜单 AI 子菜单来自动态配置
 *   V8 悬浮窗选区卡片按钮来自动态配置
 *   V9 设置页：选区快捷操作面板可排序改名改提示词并保存生效
 *   V10 修改 selection-actions.json 后选区栏按钮动态变化（非写死）
 * 注意：声明顺序 V10 先于 V9（serial 按声明顺序执行）——V9 依赖 V10 写入又删除自定义配置后回到默认，勿按编号调整声明顺序
 */
import { test, expect, _electron as electron, type Page, type ElectronApplication } from '@playwright/test'
import { mkdtemp, writeFile, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedOutlineFile, seedBodyChapter } from './helpers/workspace'
import { readFactoryJson } from './fixtures/factory-json'
import { e2eResultsRoot } from './helpers/electron-session'

test.setTimeout(120_000)

let app: ElectronApplication
let page: Page
let workspaceRoot: string
let userDataDir: string

async function shot(name: string) {
  const dir = join(e2eResultsRoot, 'fix-verification')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${name}.png`)
  await page.screenshot({ path: file, fullPage: false })
}

// V1-V10 经模块级 app/page 强顺序耦合（前一用例创建/重开窗口供后续使用）：
// 声明 serial 模式，前置失败时后续用例直接跳过，避免级联误导性报错。
test.describe('V1-V10 修复验证（串行）', () => {
  test.describe.configure({ mode: 'serial' })

  test.beforeAll(async () => {
    // 会话独立 userData 目录：避免共享 ~/.inkmind 被并发/孤儿实例污染。
    // 配置根说明：应用级 config.json 位于 userDataDir；工作区级配置（如 selection-actions.json）
    // 位于 config.json 指向的 workspaceRoot/.inkmind（getWorkspaceRoot 读 userDataDir/config.json），两者一致。
    userDataDir = await mkdtemp(join(tmpdir(), 'e2e-fix-userdata-'))
    workspaceRoot = await mkdtemp(join(tmpdir(), 'e2e-fix-'))
    await writeFile(join(userDataDir, 'config.json'), JSON.stringify({ workspaceRoot, novels: [], uiPreferences: {} }), 'utf-8')

    app = await electron.launch({
      args: [join(process.cwd(), 'out', 'main', 'index.js'), `--user-data-dir=${userDataDir}`],
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'test' },
    })
    page = await app.firstWindow()
    // 等待渲染窗真正就绪后再清理 localStorage：首窗异常立即暴露，不吞错
    await page.waitForSelector('.novel-list-view', { timeout: 20_000 })
    await page.evaluate(() => localStorage.clear())
  })

  test.afterAll(async () => {
    // beforeAll 可能在 electron.launch 前/之时抛错（app 未赋值）：判空避免 TypeError 掩盖真实首因（与 closeElectronSession 判空兜底一致）
    try { await app?.close() } finally {
      await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined)
      await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  test('V1-V3 面板布局：无快捷按钮 / scope-bar 在输入框上方 / 标题不换行', async () => {
    await expect(page.locator('.novel-list-view')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '新建小说' }).first().click()
    const dialog = page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
    await expect(dialog).toBeVisible()
    await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill('修复验证小说')
    await dialog.getByRole('button', { name: /创建/ }).click()
    const card = page.locator('.novel-card').filter({ hasText: '修复验证小说' })
    await expect(card).toBeVisible({ timeout: 10_000 })
    // 新契约：初始目录为空；V5 依赖的总纲文档由测试在打开工作台前落盘
    await seedOutlineFile({ workspaceRoot, configFile: join(userDataDir, 'config.json') }, '修复验证小说')
    // V6 起需要正文文件：选区栏已门控为仅正文目录出现（与「文章重写…」同口径），总纲 .md 上不再弹出
    await seedBodyChapter({ workspaceRoot, configFile: join(userDataDir, 'config.json') }, '修复验证小说', '第一章.txt')
    const opened = app.waitForEvent('window')
    await card.click()
    page = await opened
    await expect(page.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })

    // 打开 AI 面板
    if (await page.locator('.workspace-panel.open').count() === 0) {
      await page.getByRole('button', { name: 'AI 助手' }).click()
    }
    const panel = page.locator('.workspace-panel.open')
    await expect(panel).toBeVisible()

    // V1: 快捷按钮区已移除
    expect(await panel.locator('.quick-commands').count()).toBe(0)
    expect(await panel.locator('.quick-cmd-btn').count()).toBe(0)
    expect(await panel.getByText('续写本章').count()).toBe(0)
    expect(await panel.getByText('润色选中段落').count()).toBe(0)

    // V2: scope-bar 在 panel-input 内、位于输入框上方
    const scopeBar = panel.locator('.chat-composer-scope')
    await expect(scopeBar).toBeVisible()
    expect(await scopeBar.getByText('工作空间', { exact: true }).count()).toBeGreaterThan(0)
    expect(await scopeBar.getByText('外部文件', { exact: true }).count()).toBeGreaterThan(0)
    const barBox = await scopeBar.boundingBox()
    const inputBox = await panel.locator('.chat-textarea textarea').boundingBox()
    expect(barBox).not.toBeNull()
    expect(inputBox).not.toBeNull()
    expect(barBox!.y + barBox!.height).toBeLessThanOrEqual(inputBox!.y + 2)
    // scope-bar 的父级是 panel-input（紧贴输入框），不是消息列表上方
    expect(await panel.locator('.chat-composer > .chat-composer-scope').count()).toBe(1)

    // V3: 标题单行
    const titleBox = await panel.locator('.chat-panel-title').boundingBox()
    expect(titleBox).not.toBeNull()
    const titleLineHeight = await panel.locator('.chat-panel-title').evaluate(el => parseFloat(getComputedStyle(el).lineHeight))
    expect(titleBox!.height).toBeLessThanOrEqual(titleLineHeight * 1.5)
    const ws = await panel.locator('.chat-panel-title').evaluate(el => getComputedStyle(el).whiteSpace)
    expect(ws).toBe('nowrap')

    await shot('01-ai-panel')
  })

  test('V4 面板宽度拖动 + 持久化', async () => {
    const panel = page.locator('.workspace-panel.open')
    await expect(panel).toBeVisible()
    const handle = page.locator('[data-testid="panel-resize-handle"]')
    const width = async () => (await panel.boundingBox())!.width
    const drag = async (deltaX: number): Promise<void> => {
      const hb = (await handle.boundingBox())!
      await page.mouse.move(hb.x + hb.width / 2, hb.y + 100)
      await page.mouse.down()
      // 慢速 VM 上鼠标事件可能被合并：多步移动
      await page.mouse.move(hb.x + hb.width / 2 + deltaX, hb.y + 100, { steps: 12 })
      await page.mouse.up()
    }
    const before = await width()
    // 收窄方向恒有富余（缺省 480 → 下限 360）：先钉「拖手柄确实改变宽度」的量级契约
    await drag(80)
    // 自动重试轮询替代固定等待：mouseup 同步触发 savePanelWidth 落盘
    await expect.poll(async () => before - await width()).toBeGreaterThanOrEqual(40)
    const narrowed = await width()
    // 拉宽方向按视口围栏收敛到可用上限（上限由左侧保底反推，本宿主不设自己的 maxWidth）：
    // 窄视口下富余可能不足 40px，故只断言「比收窄态宽」，不复制上限推导
    await drag(-2000)
    await expect.poll(async () => await width()).toBeGreaterThan(narrowed)
    const after = await width()
    // 落盘宽度轮询：宽度在 mousemove 期间即变化，localStorage 写入由 mouseup 同步触发，
    // 轮询保证 up 事件已落地再断言（替代固定等待）
    await expect.poll(() => page.evaluate(() => localStorage.getItem('inkmind-panel-width'))).not.toBeNull()
    const saved = await page.evaluate(() => localStorage.getItem('inkmind-panel-width'))
    expect(saved).not.toBeNull()
    // DOM 宽度可能滞后逻辑宽度（过渡/布局）：轮询等待收敛到落盘值再断言一致
    await expect.poll(async () => Math.abs(await width() - Number(saved))).toBeLessThanOrEqual(2) // 落盘宽度 = 实际宽度
    // 最小宽度限制：真源 defaults/constants.json ui.workspaceLayout.panelMinWidth（panel-geometry.ts PANEL_MIN_W 同源），
    // spec 不复制值——改值只动真源（与 novel-meta-transfer N1 同口径）
    const { ui: { workspaceLayout } } = await readFactoryJson<{ ui: { workspaceLayout: { panelMinWidth: number } } }>('constants.json')
    await drag(2000)
    const minW = await width()
    expect(minW).toBeGreaterThanOrEqual(workspaceLayout.panelMinWidth)
  })

  test('V5 行号槽与 500 字里程碑标记', async () => {
    // 目录树默认折叠：先展开「总纲」目录，再点击 00-总纲.md 打开编辑器
    const sidebar = page.locator('.workspace-sidebar')
    await sidebar.locator('.file-tree-node.is-directory', { hasText: '总纲' }).first().click({ timeout: 20_000 })
    const outlineFile = sidebar.locator('.file-tree-name', { hasText: '00-总纲.md' }).first()
    await expect(outlineFile).toBeVisible({ timeout: 10_000 })
    await outlineFile.click()
    await expect(page.locator('.canvas-codemirror .cm-content')).toBeVisible({ timeout: 10_000 })
    // 行号槽
    await expect(page.locator('.canvas-codemirror .cm-gutters')).toBeVisible()
    const gutterCount = await page.locator('.canvas-codemirror .cm-lineNumbers .cm-gutterElement').count()
    expect(gutterCount).toBeGreaterThan(0)

    // 写入 1200+ 字确保跨过 500/1000 两个里程碑
    const para = '墨色'.repeat(16) + '，长句继续延伸着纸上的世界。' // 每段约 40 字
    const content = Array.from({ length: 32 }, (_, i) => `第${i}段 ${para}`).join('\n')
    await page.locator('.canvas-codemirror .cm-content').fill(content)
    // 里程碑标记由编辑器装饰层异步渲染：用自动重试轮询替代固定等待后一次性 count()
    const markers = page.locator('.canvas-codemirror .cm-milestone-marker')
    await expect.poll(() => markers.count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(2) // 500 与 1000 字两个里程碑
    // 标记带 title 说明字数
    const title = await markers.first().getAttribute('title')
    expect(title).toContain('500')
    await shot('02-milestones')
  })

  test('V6 选区 AI 栏按钮为动态配置默认项（仅正文目录弹出）', async () => {
    const bar = page.locator('.selection-ai-bar')
    // 门控负向：V5 遗留的活动标签是总纲 .md（非正文目录），全选后选区栏不得出现。
    // 选区已生效的前提下给 1.5s 采样窗口（toBeVisible 自动重试的对偶：负向断言无重试语义，
    // 若门控被移除，选区栏会在选区建立的同一响应帧内渲染，1.5s 内必然可见）
    const outlineCm = page.locator('.canvas-codemirror .cm-content')
    await outlineCm.click()
    await page.keyboard.press('Control+a')
    await page.waitForTimeout(1_500)
    await expect(bar).toHaveCount(0)
    await page.keyboard.press('ArrowLeft') // 收起选区，避免残留选区影响后续用例

    // 正向：打开正文章节（目录树默认折叠，先展开「正文」再点击 第一章.txt）
    const sidebar = page.locator('.workspace-sidebar')
    await sidebar.locator('.file-tree-node.is-directory', { hasText: '正文' }).first().click({ timeout: 20_000 })
    const bodyFile = sidebar.locator('.file-tree-name', { hasText: '第一章.txt' }).first()
    await expect(bodyFile).toBeVisible({ timeout: 10_000 })
    await bodyFile.click()
    await expect(page.locator('.canvas-codemirror .cm-content')).toBeVisible({ timeout: 10_000 })

    const cm = page.locator('.canvas-codemirror .cm-content')
    await cm.click()
    await page.keyboard.press('Control+a')
    // 选区栏出现由下方 toBeVisible 自动重试保证，无需固定延时
    await expect(bar).toBeVisible({ timeout: 5_000 })
    // 默认八个动态按钮 + ⚡润色重写（此处抽验基础五项 + 固定项）
    for (const label of ['润色', '扩写', '缩句', '重写', '续写', '润色重写']) {
      expect(await bar.getByRole('button', { name: new RegExp(label) }).count()).toBeGreaterThan(0)
    }
    // 旧的写死按钮（改写/延展/分析/检查）不应作为独立按钮存在
    expect(await bar.getByRole('button', { name: /^改写$/ }).count()).toBe(0)
    expect(await bar.getByRole('button', { name: /^延展$/ }).count()).toBe(0)
    await shot('03-selection-bar')
    await page.keyboard.press('Escape')
  })

  test('V7 右键菜单 AI 子菜单为动态配置', async () => {
    const cm = page.locator('.canvas-codemirror .cm-content')
    await cm.click()
    await page.keyboard.press('Control+a')
    await cm.click({ button: 'right' })
    const menu = page.locator('.editor-context-menu')
    await expect(menu).toBeVisible()
    await menu.getByText('AI 操作').hover()
    const submenu = page.locator('.ai-submenu')
    await expect(submenu).toBeVisible()
    for (const label of ['润色', '扩写', '缩句']) {
      expect(await submenu.getByRole('menuitem', { name: new RegExp(label) }).count()).toBeGreaterThan(0)
    }
    await shot('04-context-menu')
    // 收起右键菜单：焦点在 CodeMirror 时 Escape 归编辑器所有（清选区、不关菜单），
    // 菜单需在焦点移出编辑器后用 Escape 收起（画布点击会被菜单挡）——
    // 留着不收会挡住下一个用例的点击
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })
  })

  test('V8 悬浮窗选区卡片按钮为动态配置', async () => {
    // V7 的右键操作会收起选区：先全选重建选区，再打开悬浮窗
    const cm = page.locator('.canvas-codemirror .cm-content')
    await cm.click()
    await page.keyboard.press('Control+a')
    // 悬浮窗打开后由 dock/selCard 的可见断言自动重试，无需固定延时
    // 打开悬浮窗
    await page.getByRole('button', { name: '写作助手（绑定当前文件）' }).click()
    const dock = page.locator('.floating-assistant')
    await expect(dock).toBeVisible()
    // 已有全选选区时应有选区卡片与动态按钮
    const selCard = page.locator('.dock-selection')
    await expect(selCard).toBeVisible({ timeout: 5_000 })
    for (const label of ['润色', '扩写', '缩句', '重写', '续写']) {
      expect(await selCard.getByRole('button', { name: new RegExp(label) }).count()).toBeGreaterThan(0)
    }
    // 旧写死"改写选区"不应存在
    expect(await selCard.getByRole('button', { name: '改写选区' }).count()).toBe(0)
    await shot('05-floating-assistant')
  })

  test('V10 快捷操作配置持久化并驱动 UI（增删改生效）', async () => {
    // 直接写配置文件（绕过设置面板 UI，验证消费端读取）。
    // 配置根与 beforeAll 一致：workspaceRoot/.inkmind（应用从 userDataDir/config.json 解析 workspaceRoot）
    const novelAgentDir = join(workspaceRoot, '.inkmind')
    await mkdir(novelAgentDir, { recursive: true })
    await writeFile(join(novelAgentDir, 'selection-actions.json'), JSON.stringify([
      { id: 'a1', label: '魔法润色', prompt: '先调用 get_selection，再用魔法风格润色。' },
      { id: 'a2', label: '极简缩写', prompt: '先调用 get_selection，再缩到最短。' },
    ]), 'utf-8')
    // 关闭工作区窗口并从列表重开（新挂载组件经 IPC 重读配置，规避重载竞态）
    const listWin = app.windows().find(w => w !== page)
    if (!listWin) throw new Error('未找到小说列表窗口：V10 需经列表窗口重开工作区以重读配置')
    const reopened = app.waitForEvent('window')
    await page.close()
    await listWin.locator('.novel-card').filter({ hasText: '修复验证小说' }).click()
    page = await reopened
    await expect(page.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
    // 重开正文章节（标签页状态不跨窗口保留；选区栏门控为仅正文目录弹出，V6 同口径）
    await page.locator('.workspace-sidebar .file-tree-node.is-directory', { hasText: '正文' }).first().click()
    await page.locator('.workspace-sidebar .file-tree-name', { hasText: '第一章.txt' }).first().click()
    await expect(page.locator('.canvas-codemirror .cm-content')).toBeVisible({ timeout: 10_000 })

    const cm = page.locator('.canvas-codemirror .cm-content')
    await cm.click()
    await page.keyboard.press('Control+a')
    // 选区栏出现由下方 toBeVisible 自动重试保证，无需固定延时
    const bar = page.locator('.selection-ai-bar')
    await expect(bar).toBeVisible({ timeout: 5_000 })
    expect(await bar.getByRole('button', { name: '魔法润色' }).count()).toBe(1)
    expect(await bar.getByRole('button', { name: '极简缩写' }).count()).toBe(1)
    // 旧默认按钮不应出现（已被自定义配置替换）
    expect(await bar.getByRole('button', { name: /^润色$/ }).count()).toBe(0)
    await shot('06-custom-actions')
  })

  test('V9 设置页选区快捷操作面板：改名改提示词排序保存', async () => {
    // 清掉 V10 写入的自定义配置回到默认（面板经 IPC 直接读盘）
    await rm(join(workspaceRoot, '.inkmind', 'selection-actions.json'), { force: true })

    // 打开设置窗口（单例窗口：经工作区顶栏“设置”按钮 IPC 创建）
    const settingsOpened = app.waitForEvent('window')
    await page.locator('.topbar-btn[title="设置"]').click()
    const settingsWin = await settingsOpened
    await expect(settingsWin.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })

    // 进入“选区快捷操作”面板
    await settingsWin.locator('.settings-nav-item').filter({ hasText: '选区快捷操作' }).click()
    const panel = settingsWin.locator('.actions-panel')
    await expect(panel.locator('.action-item').first()).toBeVisible({ timeout: 10_000 })
    // 显式前提：V10 自定义配置已删除，面板应冷加载默认 8 项且首项为「润色」，
    // 避免短暂渲染上一次缓存导致改名定位前提被破坏
    await expect(panel.locator('.action-item')).toHaveCount(8, { timeout: 10_000 })
    await expect(panel.locator('.action-item').first().locator('.label-input input')).toHaveValue('润色')

    // 改名 + 改提示词：默认第一项「润色」→「魔法润色」
    const firstItem = panel.locator('.action-item').first()
    await firstItem.locator('.label-input input').fill('魔法润色')
    // prompt-input class 已随组件清理删除：每个 action-item 仅一个 textarea，直接定位
    await firstItem.locator('textarea').fill('先调用 get_selection，再用魔法风格润色。')
    // 排序：第二项「扩写」上移到首位
    await panel.locator('.action-item').nth(1).getByRole('button', { name: '上移' }).click()
    // 保存
    await panel.getByRole('button', { name: '保存' }).click()
    await expect(settingsWin.locator('.n-message').filter({ hasText: '快捷操作已保存' })).toBeVisible({ timeout: 10_000 })

    // 落盘验证（磁盘为独立信息源）：排序使「扩写」居首，改名与提示词生效于原第一项
    const persisted = JSON.parse(await readFile(join(workspaceRoot, '.inkmind', 'selection-actions.json'), 'utf-8')) as unknown[]
    expect(persisted).toHaveLength(8)
    expect(persisted[0]).toMatchObject({ label: '扩写' })
    expect(persisted[1]).toMatchObject({ label: '魔法润色', prompt: '先调用 get_selection，再用魔法风格润色。' })

    await settingsWin.close()
  })
})
