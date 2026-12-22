/**
 * settings-ia E2E 测试 - 设置页信息架构重构与界面交互优化的全量契约
 *
 * 覆盖变更面（与本次重构一一对应，逐条断言可观察行为）：
 * A. 分组导航：5 个分组标题及其成员归属、分组标题 sticky、宽/中窄/极窄三档响应式形态；
 * B. 面板挂载映射：19 个面板 id → 面板根类 + SettingsSection 标题与导航标签全等 + 副标题文案；
 * C. 空态一致性：供应商（无双重 padding）/绑定（居中引导 + 跳转）/自定义代理（空态内联 CTA、页脚隐藏）/
 *    用量（count=0 隐藏表格只留单一空态文案）/建议（删空后引导 + 恢复默认）；
 * D. 拆分面板：代理指令（外层标题「代理指令」+ 内层「指令内容」去重）/
 *    模型工具（内置工具与写作参数卡；联网搜索与 workflow 无设置面）与 MCP 接入（textarea
 *    铺满面板、外部服务器/对外服务两段分工、双向接入说明）；
 * E. 默认作者名迁入图像生成面板：保存落盘 config.json defaultAuthorName、重开回显、清除；
 * F. 列表控件尺度与层级：删除/卸载钮 small 档（高度 ≥26px）、不可点击卡片无 hover 反馈（背景/边框均不变）、
 *    alert 长说明在正文槽、按钮名输入 260、建议面板选择器 small 档/单行工具栏/收敛行高与逐卡 label 移除、卡片间距 sp-3；
 * G. 代理配置列表跨行对齐（subgrid 共享列轨道：概要列 x 起点逐行全等）+ 截断 title 回显 + 窄档换行；
 * H. 其余细节：字体面板末行去线/数值自适应/1000px 堆叠、图像作者名分区分隔线、
 *    迁移卡片表面统一与结果提示浅底、关于作者面板的作者信息与支持方式图片。

 *
 * 视口口径：应用物理窗口下限 1280px（constants windows.minWidth），低于下限的媒体查询
 * 经 emulateCssViewport（CDP 设备度量覆盖）仿真，断言仅用 computed style / boundingBox。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  closeElectronSession,
  emulateCssViewport,
  launchElectronSession,
  projectRoot,
  type ElectronSession,
} from './helpers/electron-session'

import { readFactoryJson } from './fixtures/factory-json'
test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

let session: ElectronSession
let settings: Page

/** 面板清单与分组归属（SettingsNav NAV_GROUPS 的 e2e 侧镜像，演进时同步） */
const NAV_GROUPS: Array<{ title: string; panels: string[] }> = [
  { title: '通用', panels: ['作品存放目录', '字体大小', '主题', '托盘', '关于作者'] },
  { title: '模型与图像', panels: ['供应商配置', '模型与代理绑定', '上下文压缩'] },
  { title: '代理与工具', panels: ['代理配置', '自定义代理', '技能管理', '代理指令', '模型工具', 'MCP 接入'] },
  { title: '写作辅助', panels: ['选区快捷操作', '代理快捷建议'] },
  { title: '数据', panels: ['用量统计', '备份与迁移'] },
]
const ALL_LABELS = NAV_GROUPS.flatMap(group => group.panels)

/** 面板标签 → 面板根类（SettingsLayout 挂载映射的 e2e 侧镜像） */
const PANEL_ROOTS: Record<string, string> = {
  作品存放目录: '.workspace-panel',
  字体大小: '.font-sizes-panel',
  主题: '.theme-panel',
  供应商配置: '.provider-list',
  模型与代理绑定: '.binding-panel',
  上下文压缩: '.compaction-panel',
  代理配置: '.agents-prompt-panel',
  自定义代理: '.custom-agents-panel',
  技能管理: '.skill-panel',
  代理指令: '.global-instructions-panel',
  模型工具: '.model-tools-panel',
  'MCP 接入': '.mcp-access-panel',
  选区快捷操作: '.actions-panel',
  代理快捷建议: '.suggestions-panel',
  用量统计: '.usage-panel',
  备份与迁移: '.transfer-panel',
  关于作者: '.about-panel',
}

/** 设计 token 解析为 computed 颜色（探针元素承载 var()，免 hex/rgb 手工换算） */
async function tokenColor(page: Page, token: string): Promise<string> {
  return page.evaluate(name => {
    const probe = document.createElement('div')
    probe.style.color = `var(${name})`
    document.body.appendChild(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  }, token)
}

async function openSettingsWindow(): Promise<Page> {
  if (settings && !settings.isClosed()) return settings
  const opened = session.app.waitForEvent('window', { timeout: 15_000 })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
  return settings
}

/** 导航切换：active 类高亮为切换完成的确定性信号（对齐 settings-global-skill 口径） */
async function gotoPanel(label: string): Promise<void> {
  await settings.locator('.settings-nav-item').filter({ hasText: new RegExp(`^${label}$`) }).click()
  await expect(settings.locator('.settings-nav-item.active')).toHaveText(label)
}

/** 当前激活面板的 SettingsSection 标题文本 */
async function sectionTitle(): Promise<string> {
  return ((await settings.locator('.settings-scroll .settings-section-title').first().textContent()) ?? '').trim()
}

/** hover 前后某 CSS 属性值（用于断言「hover 只改背景/不改边框」类契约，免 token 换算） */
async function hoverPropDiff(locator: ReturnType<Page['locator']>, prop: 'borderTopColor' | 'backgroundColor') {
  // 前序操作的鼠标可能仍停在目标上：测 before 前归位并等过渡回原，保证 before/after 口径干净
  await settings.mouse.move(0, 0)
  await settings.waitForTimeout(350)
  const before = await locator.evaluate((el, p) => getComputedStyle(el)[p as keyof CSSStyleDeclaration] as string, prop)
  await locator.hover()
  await settings.waitForTimeout(350) // 过渡时长余量（duration-fast/base 均 <300ms）
  const after = await locator.evaluate((el, p) => getComputedStyle(el)[p as keyof CSSStyleDeclaration] as string, prop)
  await settings.mouse.move(0, 0)
  return { before, after }
}

test.beforeAll(async () => {
  // 全新工作空间不预置供应商，供应商与绑定空态天然可达。
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-settings-ia-'))
  await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
  session = await launchElectronSession('settings-ia', { workspaceRoot })
  await openSettingsWindow()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

// ==================== A. 分组导航结构 ====================

test('A1: 五个分组标题按序渲染且成员归属正确', async () => {
  const titles = await settings.locator('.settings-nav-group-title').allTextContents()
  expect(titles.map(t => t.trim())).toEqual(NAV_GROUPS.map(g => g.title))
  for (const group of NAV_GROUPS) {
    for (const label of group.panels) {
      const item = settings.locator('.settings-nav-item').filter({ hasText: new RegExp(`^${label}$`) })
      await expect(item).toHaveCount(1)
      const ownerTitle = await item.evaluate(el =>
        (el.closest('.settings-nav-group')?.querySelector('.settings-nav-group-title')?.textContent ?? '').trim())
      expect(ownerTitle, `导航项「${label}」应归属分组「${group.title}」`).toBe(group.title)
    }
  }
})

test('A2: 分组标题 sticky 粘顶（矮窗滚动时归属可见）', async () => {
  const position = await settings.locator('.settings-nav-group-title').first()
    .evaluate(el => getComputedStyle(el).position)
  expect(position).toBe('sticky')
})

test('A3: 宽窗侧栏 232px 纵向清单（过滤框常驻 + 清单区独立滚动）', async () => {
  const nav = settings.locator('.settings-nav')
  const box = await nav.boundingBox()
  // 宽度是设计令牌决策（232px，容纳「作品存放目录」等最长条目 + 胶囊内衬），
  // 单一凭据在 design-spec.spec.ts 的 PAGE-003（此处对齐同一口径，避免两处互相矛盾）
  expect(box?.width).toBe(232)
  // 纵向清单：外壳是列向 flex（顶部常驻过滤框 + 下方可滚清单区），
  // 横排滚动形态只允许出现在 <640px 档。断言 flex-direction 而非 display：
  // 「不是横排」才是本用例的意图，display 是否为 flex 只是当时的实现代理
  expect(await nav.evaluate(el => getComputedStyle(el).flexDirection),
    '宽窗导航应为纵向列（横滚形态仅在极窄档启用）').toBe('column')
  // 过滤框常驻在清单区之外：清单滚动不带走寻址入口
  expect(await settings.locator('.settings-nav-filter').count()).toBe(1)
  expect(await settings.locator('.settings-nav-scroll').evaluate(el => getComputedStyle(el).overflowY))
    .toMatch(/auto|scroll/)
})

test('A4: 中窄窗（900px 档）侧栏收窄为 176px 且保持纵向', async () => {
  const restore = await emulateCssViewport(settings, { width: 900, height: 700 })
  try {
    const nav = settings.locator('.settings-nav')
    await expect.poll(() => nav.evaluate(el => getComputedStyle(el).width)).toBe('176px')
    await expect.poll(() => nav.evaluate(el => getComputedStyle(el).flexDirection)).toBe('column')
    // 分组标题在纵向形态下保持可见（归属信息不丢）
    await expect(settings.locator('.settings-nav-group-title').first()).toBeVisible()
  } finally {
    await restore()
  }
})

test('A5: 极窄窗（<640px）导航降级为单行横滚、分组标题隐藏', async () => {
  const restore = await emulateCssViewport(settings, { width: 620, height: 680 })
  try {
    // 横排滚动的是清单区（.settings-nav-scroll）：外壳恒为列（过滤框在上、清单在下），
    // 极窄档把清单区自身改成单行横滚条
    const strip = settings.locator('.settings-nav-scroll')
    await expect.poll(() => strip.evaluate(el => getComputedStyle(el).flexWrap)).toBe('nowrap')
    await expect.poll(() => strip.evaluate(el => getComputedStyle(el).overflowX)).toBe('auto')
    await expect.poll(() => strip.evaluate(el => getComputedStyle(el).flexDirection)).toBe('row')
    await expect(settings.locator('.settings-nav-group-title').first()).toBeHidden()
    // 项不换行：横向滚动可达全部面板
    await expect.poll(() => settings.locator('.settings-nav-item').first()
      .evaluate(el => getComputedStyle(el).whiteSpace)).toBe('nowrap')
    // 外壳纵向堆叠（内容区不被导航吞高度）
    await expect.poll(() => settings.locator('.settings-layout')
      .evaluate(el => getComputedStyle(el).flexDirection)).toBe('column')
  } finally {
    await restore()
  }
})

test('A6: 中窄窗外壳保持左右分栏（仅极窄才堆叠）', async () => {
  const restore = await emulateCssViewport(settings, { width: 900, height: 700 })
  try {
    await expect.poll(() => settings.locator('.settings-layout')
      .evaluate(el => getComputedStyle(el).flexDirection)).toBe('row')
  } finally {
    await restore()
  }
})

test('A7: 侧栏底部常驻当前版本号（与 package.json 版本一致）', async () => {
  const footer = settings.locator('[data-testid="settings-app-version"]')
  await expect(footer).toBeVisible()
  // 版本真源 = package.json 的 version（主进程经 app.getVersion() 读取）
  const pkg = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf-8')) as { version: string }
  await expect(footer).toContainText(pkg.version)
  // 版本号是应用自身标识信息，不占导航分组位（不进面板清单与过滤检索）
  expect(await settings.locator('.settings-nav-item').filter({ hasText: pkg.version }).count()).toBe(0)
})

// ==================== B. 面板挂载映射与标题链 ====================

test('B1: 18 个面板挂载根类与分区标题均与导航标签全等', async () => {
  for (const label of ALL_LABELS) {
    await gotoPanel(label)
    await expect(settings.locator(PANEL_ROOTS[label])).toBeVisible({ timeout: 15_000 })
    expect(await sectionTitle(), `面板「${label}」的分区标题应与导航标签全等`).toBe(label)
  }
})

test('B2: 拆分与迁移面板的副标题文案准确', async () => {
  await gotoPanel('代理指令')
  await expect(settings.locator('.settings-header')).toContainText('AGENTS.md')
  await gotoPanel('模型工具')
  await expect(settings.locator('.settings-header')).toContainText('降得快')
  await expect(settings.locator('.settings-header')).toContainText('朱雀检测')
  // 图像生成与编辑工具统一收进模型工具页（与降得快 / 朱雀检测同一菜单页）
  await expect(settings.locator('.model-tools-panel .image-panel')).toBeVisible({ timeout: 15_000 })
  await expect(settings.locator('.model-tools-panel .image-panel .author-section')).toBeVisible()
  await gotoPanel('MCP 接入')
  await expect(settings.locator('.settings-header')).toContainText('MCP 服务器')
  await expect(settings.locator('.settings-header')).toContainText('对外开放')
})

// ==================== C. 空态一致性 ====================

test('B3: 模型工具页独立展示工作空间默认写作参数（结构化 JSON 可读可改）', async () => {
  await gotoPanel('模型工具')
  const panel = settings.locator('.model-tools-panel')
  await expect(panel).toBeVisible({ timeout: 15_000 })
  await expect(panel.getByTestId('writing-params-global')).toBeVisible()
  await expect(panel.getByTestId('writing-params-global-chapterWords-min')).toBeVisible()
  await expect(panel.getByTestId('writing-params-global-seconds-min')).toBeVisible()
  // 旧内置工具变量卡与已下线的剧本字数/场数门槛不再出现
  await expect(panel.getByTestId('builtin-tool-writing_params')).toHaveCount(0)
  await expect(panel.getByTestId('writing-params-global-episodeWords-min')).toHaveCount(0)
  await expect(panel.getByTestId('writing-params-global-sceneCount-min')).toHaveCount(0)
})

test('C1: 供应商空态无双重 padding（外层 margin 归零）', async () => {
  await gotoPanel('供应商配置')
  const empty = settings.locator('.provider-list-empty')
  await expect(empty).toBeVisible()
  const margin = await empty.evaluate(el => getComputedStyle(el).marginTop)
  expect(margin).toBe('0px')
})

test('C2: 绑定空态为居中引导且跳转按钮直达供应商面板', async () => {
  await gotoPanel('模型与代理绑定')
  const guide = settings.locator('.binding-empty-guide')
  await expect(guide).toBeVisible()
  const direction = await guide.evaluate(el => getComputedStyle(el).flexDirection)
  expect(direction, '空态引导应纵向居中（column），与居中大空态同口径').toBe('column')
  await guide.getByRole('button', { name: '前往供应商配置' }).click()
  await expect(settings.locator('.settings-nav-item.active')).toHaveText('供应商配置')
})

test('C3: 自定义代理空态内联新建按钮、页脚 CTA 隐藏；新建后行卡片与操作钮尺度正确', async () => {
  await gotoPanel('自定义代理')
  const empty = settings.locator('.custom-agents-empty')
  await expect(empty).toBeVisible()
  await expect(empty.getByRole('button', { name: '新建自定义代理' })).toBeVisible()
  await expect(settings.locator('.custom-agents-footer')).toHaveCount(0)

  // 新建一个代理：空态 → 列表，页脚 CTA 回归
  await empty.getByRole('button', { name: '新建自定义代理' }).click()
  const dialog = settings.locator('.n-modal')
  await dialog.getByPlaceholder('小写字母开头，仅含字母数字与连字符').fill('e2e-ca')
  await dialog.getByPlaceholder('展示在选择器中的名称').fill('E2E 自定义代理')
  await dialog.locator('textarea').first().fill('端到端测试人设')
  await dialog.getByRole('button', { name: '保存' }).click()
  const row = settings.locator('.custom-agent-row').filter({ hasText: 'e2e-ca' })
  await expect(row).toBeVisible({ timeout: 15_000 })
  await expect(settings.locator('.custom-agents-footer')).toBeVisible()

  // 行卡片表面统一为 panel-raised（与技能/选区卡片同口径）
  const bg = await row.evaluate(el => getComputedStyle(el).backgroundColor)
  const raised = await tokenColor(settings, '--ink-panel-raised')
  expect(bg, `自定义代理行卡片底色应为 panel-raised（${raised}）`).toBe(raised)
  // 名称溢出保护：ellipsis 生效
  const nameOverflow = await row.locator('.custom-agent-name').evaluate(el => getComputedStyle(el).textOverflow)
  expect(nameOverflow).toBe('ellipsis')
  // 操作钮 small 档（高度 ≥26px，tiny 档约 22px）
  const editBox = await row.getByRole('button', { name: '编辑' }).boundingBox()
  expect(editBox?.height).toBeGreaterThanOrEqual(26)

  // 清理：删除（confirm 对话框）恢复空态口径，避免污染后续用例
  await row.getByRole('button', { name: '删除' }).click()
  await settings.locator('.n-dialog').getByRole('button', { name: '删除' }).click()
  await expect(settings.locator('.custom-agents-empty')).toBeVisible({ timeout: 15_000 })
})

test('C4: 用量空结果单一空态（表格隐藏、自定义文案在场）', async () => {
  await gotoPanel('用量统计')
  const panel = settings.locator('.usage-panel')
  // 无种子台账：count=0 → 表格不渲染（其自带「暂无数据」占位消失），只留自定义空态文案
  await expect(panel.locator('.n-data-table')).toHaveCount(0)
  await expect(panel.locator('.empty')).toBeVisible()
  await expect(panel.locator('.empty')).not.toHaveText('暂无数据')
})

// ==================== D. 拆分面板契约 ====================

test('D1: 代理指令面板内外标题去重（外层「代理指令」+ 内层「指令内容」）', async () => {
  await gotoPanel('代理指令')
  const panel = settings.locator('.global-instructions-panel')
  await expect(panel.locator('.instructions-section-title')).toHaveText('指令内容')
  const titles = await settings.locator('.settings-scroll').getByText('代理指令', { exact: true }).allTextContents()
  expect(titles.filter(t => t === '代理指令').length, '分区标题只应出现一次「代理指令」').toBe(1)
})

test('D2: MCP 接入页：外部服务器 JSON 配置铺满面板，双向接入两段共存', async () => {
  await gotoPanel('MCP 接入')
  const panel = settings.locator('.mcp-access-panel')
  const textarea = panel.locator('textarea').first()
  await expect(textarea).toBeVisible({ timeout: 15_000 })
  // 铺满口径（编码约定：面板与 JSON 输入横向占满，不再按固定上限封顶留右侧空白）：
  // n-input 根宽与面板内容宽一致（容 2px），文本域元素再收 Naive 内置内衬（差值属组件 chrome），
  // 且文本域本身必然超过旧 760px 上限
  const box = await textarea.boundingBox()
  const panelBox = await panel.boundingBox()
  const inputBox = await panel.locator('.n-input.ma-mono').first().boundingBox()
  expect(box?.width).toBeGreaterThan(761)
  expect(Math.abs((inputBox?.width ?? 0) - (panelBox?.width ?? 0))).toBeLessThanOrEqual(2)
  // 顶部 alert 只承担双向接入说明；配置文件路径独立成行（外部服务器配置段落盘位置）
  const alertText = await panel.locator('.n-alert').first().textContent()
  expect(alertText).toContain('连接外部 MCP 服务器')
  expect(alertText).toContain('对外 MCP 服务')
  await expect(panel.locator('[data-testid="mcp-config-path"]')).toContainText('settings.yaml')
})

test('D3: 模型工具页：三项工具卡（含写作参数），联网搜索与 workflow 无设置面', async () => {
  await gotoPanel('模型工具')
  const panel = settings.locator('.model-tools-panel')
  await expect(panel.locator('.n-spin-body, .mt-loading')).toHaveCount(0, { timeout: 15_000 })
  // 两张内置工具卡片与裸工具名在场；写作参数为独立 JSON 区块（无旧内置工具变量卡）
  await expect(panel.locator('[data-testid="builtin-tool-zhuque"]')).toBeVisible()
  await expect(panel.locator('[data-testid="builtin-tool-jiang_de_kuai"]')).toBeVisible()
  await expect(panel.locator('[data-testid="builtin-tool-writing_params"]')).toHaveCount(0)
  await expect(panel.locator('[data-testid="writing-params-global"]')).toBeVisible()
  // 联网搜索与 workflow 无独立设置面：2.0 读全部工具目录会列出工具名/说明，但不应有内置开关卡或保存面
  await expect(panel.locator('[data-testid="builtin-tool-web_search"]')).toHaveCount(0)
  await expect(panel.locator('[data-testid="builtin-tool-workflow"]')).toHaveCount(0)
  // 无整页「保存」按钮：内置工具区仅各卡自己的密钥/变量保存；图像工具区的保存钮属图像配置
  const builtinSection = panel.locator('.mt-section').filter({ has: panel.locator('[data-testid="builtin-tool-zhuque"]') })
  await expect(builtinSection.getByRole('button', { name: '保存', exact: true })).toHaveCount(0)
  // workflow 编排工具不再有独立开关：工具与其它工具同一把尺，由工具绑定逐代理勾选
  await expect(panel.locator('[data-testid="workflow-tool-switch"]')).toHaveCount(0)
  // 两页分工：MCP 服务器配置只在 MCP 接入页，模型工具页无 JSON 文本域
  await expect(panel.locator('textarea')).toHaveCount(0)
})

// ==================== E. 默认作者名迁入图像生成面板 ====================

test('E1: 作者名保存落盘 config.json、重开回显、清除生效', async () => {
  await gotoPanel('模型工具')
  const panel = settings.locator('.image-panel')
  const section = panel.locator('.author-section')
  await expect(section).toBeVisible({ timeout: 15_000 })
  await expect(section.locator('.author-section-title')).toHaveText('默认作者名')
  // 分区分隔线（与供应商清单划界）
  const borderTop = await section.evaluate(el => getComputedStyle(el).borderTopWidth)
  expect(borderTop).toBe('1px')

  const input = section.locator('input')
  const saveBtn = section.getByRole('button', { name: '保存' })
  await expect(saveBtn).toBeDisabled()

  await input.fill('E2E 作者')
  await expect(saveBtn).toBeEnabled()
  await saveBtn.click()
  await expect(settings.locator('.n-message').filter({ hasText: '默认作者名已保存' })).toBeVisible({ timeout: 15_000 })
  // 磁盘为独立信息源：config.json defaultAuthorName 落盘
  await expect.poll(async () => {
    const config = JSON.parse(await readFile(session.configFile, 'utf8')) as { defaultAuthorName?: string }
    return config.defaultAuthorName
  }).toBe('E2E 作者')

  // 重开面板回显（loadAuthor 挂载期加载）
  await gotoPanel('字体大小')
  await gotoPanel('模型工具')
  await expect(settings.locator('.image-panel .author-section input')).toHaveValue('E2E 作者', { timeout: 15_000 })

  // 清除：留空保存即删除
  await settings.locator('.image-panel .author-section input').fill('')
  await settings.locator('.image-panel .author-section').getByRole('button', { name: '保存' }).click()
  await expect.poll(async () => {
    const config = JSON.parse(await readFile(session.configFile, 'utf8')) as { defaultAuthorName?: string }
    return config.defaultAuthorName
  }).toBe('')
})

// ==================== F. 列表控件尺度与层级 ====================

test('F1: 选区面板 alert 长说明在正文槽、删除钮 small 档、卡片间距与 hover 口径', async () => {
  await gotoPanel('选区快捷操作')
  const panel = settings.locator('.actions-panel')
  const alert = panel.locator('.n-alert').first()
  // 标题槽只留短标题，长说明在正文（正文槽说明选区由 get_selection 工具读取）
  await expect(alert.locator('.n-alert-body__title')).toContainText('快捷按钮说明')
  await expect(alert).toContainText('get_selection')

  // 删除钮 small 档（≥26px）
  const delBox = await panel.locator('.action-item').first().getByRole('button', { name: '删除' }).boundingBox()
  expect(delBox?.height).toBeGreaterThanOrEqual(26)

  // 卡片间距 sp-3（12px）
  const gap = await panel.locator('.actions-list').evaluate(el => getComputedStyle(el).gap)
  expect(gap).toContain('12px')

  // 不可点击卡片：不随 hover 变化（悬停态只属于可交互元素，只读容器变色会给出「整卡可点」的假暗示）
  const card = panel.locator('.action-item').first()
  const border = await hoverPropDiff(card, 'borderTopColor')
  expect(border.after, 'hover 不应改变边框色').toBe(border.before)
  const bg = await hoverPropDiff(card, 'backgroundColor')
  expect(bg.after, 'hover 不应改变背景色').toBe(bg.before)

  // 按钮名输入限宽 260px
  const labelBox = await panel.locator('.label-input').first().boundingBox()
  expect(labelBox?.width).toBeLessThanOrEqual(261)
})

test('F2: 建议面板单行工具栏与收敛行高、选择器 small 档、逐卡 label 移除、空态引导与恢复默认', async () => {
  await gotoPanel('代理快捷建议')
  const panel = settings.locator('.suggestions-panel')
  const alert = panel.locator('.n-alert').first()
  await expect(alert.locator('.n-alert-body__title')).toContainText('快捷建议说明')

  // 代理选择器与工具栏按钮同档（small ≈28px，medium ≈34px）
  const selectBox = await panel.locator('.agent-select').boundingBox()
  expect(selectBox?.height).toBeLessThanOrEqual(30)

  // 单行工具栏：代理选择器与保存钮垂直重叠（同排），计数与按钮不再各占一行；
  // 布局收敛断言用 poll：挂载瞬态（选择器宽度注入前）的重排不构成缺陷，持续换行才失败
  await expect.poll(async () => {
    const select = await panel.locator('.agent-select').boundingBox()
    const save = await panel.getByRole('button', { name: '保存', exact: true }).boundingBox()
    if (!select || !save) return -1
    return Math.min(select.y + select.height, save.y + save.height) - Math.max(select.y, save.y)
  }, { timeout: 10_000 }).toBeGreaterThan(10)

  // 单字段卡片：排序簇横排后行高收敛，不再被竖排排序钮撑出空白带
  const cardBox = await panel.locator('.action-item').first().boundingBox()
  expect(cardBox?.height, '单行建议卡片高度应收敛（≤56px）').toBeLessThanOrEqual(56)

  // 逐卡重复 label 移除：卡片内不再渲染「建议提示词」标签
  await expect(panel.locator('.action-item .field-label')).toHaveCount(0)

  // 删空 → 引导出现；恢复默认 → 清单回归
  for (let i = 0; i < 8; i++) {
    const first = panel.locator('.action-item').first()
    if (await first.count() === 0) break
    await first.getByRole('button', { name: '删除' }).click()
    await settings.locator('.n-popconfirm').getByRole('button', { name: '确认' }).click()
    await settings.waitForTimeout(200)
  }
  await expect(panel.locator('.actions-empty-guide')).toBeVisible({ timeout: 15_000 })
  // 恢复默认按钮文案读出厂真源（agentSuggestions.ui.restoreDefaults），改文案只动 constants
  const asUi = (await readFactoryJson<{ agentSuggestions: { ui: Record<string, string> } }>('constants.json')).agentSuggestions.ui
  await panel.getByRole('button', { name: asUi.restoreDefaults }).click()
  await settings.locator('.n-dialog').getByRole('button', { name: asUi.restoreDefaults }).click()
  await expect(panel.locator('.action-item').first()).toBeVisible({ timeout: 15_000 })
  // 恢复默认经确认对话框直接落盘：草稿随 store 重建转 clean，无需再保存收口
})

test('F3: 技能面板卸载钮 small 档、名称 600 字重', async () => {
  await gotoPanel('技能管理')
  const panel = settings.locator('.skill-panel')
  // 技能按通用/全局/小说/剧本分标签展示（默认小说）：只在当前可见分类取首行，隐藏分类的 DOM 行不可见
  await panel.locator('[data-testid="skill-category-tab-novel"]').click()
  const item = panel.locator('[data-testid="skill-category-novel"] .skill-item').first()
  await expect(item).toBeVisible({ timeout: 15_000 })
  const weight = await panel.locator('.skill-name').first().evaluate(el => getComputedStyle(el).fontWeight)
  expect(Number(weight)).toBeGreaterThanOrEqual(600)
  // 卸载钮 small 档（≥26px，与选区/建议面板删除钮同口径）
  const unBox = await item.getByRole('button', { name: '卸载' }).boundingBox()
  expect(unBox?.height).toBeGreaterThanOrEqual(26)
})

test('F4: 迁移卡片表面统一且结果提示带浅底', async () => {
  await gotoPanel('备份与迁移')
  const card = settings.locator('.transfer-card').first()
  const raised = await tokenColor(settings, '--ink-panel-raised')
  const bg = await card.evaluate(el => getComputedStyle(el).backgroundColor)
  expect(bg, `迁移卡片底色应为 panel-raised（${raised}）`).toBe(raised)
  // 只读卡片：hover 无任何变化（背景与边框均不变）
  const border = await hoverPropDiff(card, 'borderTopColor')
  expect(border.after).toBe(border.before)
  const hoverBg = await hoverPropDiff(card, 'backgroundColor')
  expect(hoverBg.after).toBe(hoverBg.before)

  // 导出（mock 保存对话框）→ 成功提示带浅底
  const target = join(await mkdtemp(join(tmpdir(), 'inkmind-transfer-')), 'settings-export.zip')
  await session.app.evaluate(({ dialog }, picked) => {
    ;(dialog as unknown as Record<string, unknown>).__originalSaveDialog = dialog.showSaveDialog
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: picked })
  }, target)
  try {
    await settings.locator('[data-testid="settings-export-btn"]').click()
    const msg = settings.locator('.transfer-message.success')
    await expect(msg).toBeVisible({ timeout: 15_000 })
    const msgBg = await msg.evaluate(el => getComputedStyle(el).backgroundColor)
    expect(msgBg, '成功提示应带浅底（surface-success），纯文字行可见性偏弱').not.toBe('rgba(0, 0, 0, 0)')
  } finally {
    await session.app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      if (d.__originalSaveDialog) {
        dialog.showSaveDialog = d.__originalSaveDialog as typeof dialog.showSaveDialog
        delete d.__originalSaveDialog
      }
    })
    await rm(target, { force: true }).catch(() => undefined)
  }
})

// ==================== G. 代理配置列表跨行对齐 ====================

test('G1: 列表概要列跨行 x 起点全等（subgrid 共享列轨道）且截断带 title 回显', async () => {
  await gotoPanel('代理配置')
  const panel = settings.locator('.agents-prompt-panel')
  // 仅当前标签页可见行参与对齐检查（其它分类行 v-show 隐藏）
  const items = panel.locator('.agent-list-item:visible')
  await expect(items.first()).toBeVisible({ timeout: 15_000 })
  const count = await items.count()
  expect(count).toBeGreaterThanOrEqual(2)
  const xs: number[] = []
  for (let i = 0; i < count; i++) {
    const box = await items.nth(i).locator('.agent-item-summary').boundingBox()
    xs.push(box?.x ?? -1)
  }
  for (const x of xs) expect(Math.abs(x - xs[0]), '各行概要列起点应同一栅格').toBeLessThanOrEqual(1)
  // 截断回显：title 属性与文本同源
  const first = items.first().locator('.agent-item-summary')
  const text = (await first.textContent()) ?? ''
  expect(await first.getAttribute('title')).toBe(text)
})

test('G2: 窄档（900px）概要换行到名称下方整行展示', async () => {
  const restore = await emulateCssViewport(settings, { width: 900, height: 700 })
  try {
    const panel = settings.locator('.agents-prompt-panel')
    const row = panel.locator('.agent-list-item').first()
    await expect(row).toBeVisible({ timeout: 15_000 })
    const nameBox = await row.locator('.agent-item-main').boundingBox()
    const summaryBox = await row.locator('.agent-item-summary').boundingBox()
    expect(summaryBox?.y, '窄档概要应位于名称行下方').toBeGreaterThan((nameBox?.y ?? 0) + 4)
  } finally {
    await restore()
  }
})

// ==================== H. 其余细节 ====================

test('H1: 字体面板末行无分隔线、数值列自适应、1000px 档堆叠', async () => {
  await gotoPanel('字体大小')
  const panel = settings.locator('.font-sizes-panel')
  const rows = panel.locator('.fs-row')
  await expect(rows).toHaveCount(3)
  const lastBorder = await rows.last().evaluate(el => getComputedStyle(el).borderBottomWidth)
  expect(lastBorder, '末行分隔线应去除').toBe('0px')
  const firstBorder = await rows.first().evaluate(el => getComputedStyle(el).borderBottomWidth)
  expect(firstBorder).toBe('1px')
  const flexBasis = await panel.locator('.fs-value').first().evaluate(el => getComputedStyle(el).flexBasis)
  expect(flexBasis, '数值列宽应自适应（auto），固定 basis 会在大字号时溢出').toBe('auto')

  const restore = await emulateCssViewport(settings, { width: 960, height: 700 })
  try {
    await expect.poll(() => rows.first().evaluate(el => getComputedStyle(el).flexDirection)).toBe('column')
  } finally {
    await restore()
  }
})

test('H2: 关于作者面板展示作者信息、仓库链接与四张支持方式图片', async () => {
  await gotoPanel('关于作者')
  const panel = settings.locator('.about-panel')
  await expect(panel).toBeVisible({ timeout: 15_000 })
  await expect(panel.locator('[data-testid="about-author-name"]')).toHaveText('随心')
  await expect(panel.locator('.about-repo-link')).toHaveAttribute('href', /gitee\.com/)
  // 四张随包图片：全部成功解码（naturalWidth > 0 才算真正可见，不用仅看 <img> 是否存在）；
  // 图片解码是异步的，整套串行负载下「面板已可见」不代表四张都完成，逐张轮询到解码完成
  const images = panel.locator('.about-support-image')
  await expect(images).toHaveCount(4)
  for (const image of await images.all()) {
    await expect.poll(
      () => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
      { timeout: 10_000 },
    ).toBe(true)
  }
})
