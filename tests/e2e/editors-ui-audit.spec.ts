/**
 * 编辑器全按键走查 + UI 布局/配色取证（md / txt / .mind / .tl / .rel 五类编辑面）。
 *
 * 与既有功能规格的分工（不重复）：
 * - `mindmap-editor.spec.ts` / `timeline-editor.spec.ts` / `character-graph.spec.ts` 覆盖数据契约与
 *   核心交互（增删改落盘、拖拽、热刷新等）；
 * - 本套件补齐「每一个按钮都被点过一次」的覆盖缺口（缩放、保存、撤销/重做、源码面三键、
 *   空态按钮、右键菜单全项、面板按钮、刻度面板全按钮、检查器全按钮、布局面板等），
 *   并对每个编辑面做 UI 布局不变量断言与亮/暗两套截图取证。
 *
 * 截图产物：`logs/editors-audit-evidence/*.png`（每次运行覆盖，供人工复核 UI 布局与配色；
 * 不作为像素基线——基线口径归 visual-regression.spec.ts；放 logs/ 而非 Playwright 的 test-results/
 * 输出目录：后者每次运行起始会被 Playwright 清空，取证图留不下来）。
 * 颜色断言：元素计算样式必须等于当前主题 token 的解析值（禁硬编码色的运行时执法）。
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, projectRoot, setViewport, VISUAL_VIEWPORT, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'
import { setTheme, THEME_BG } from './helpers/theme'
import { closeAiPanel as closeAiPanelShared, collapseVersionDrawer as collapseVersionDrawerShared, openWorkspaceFile, sectionFor } from './helpers/editor-nav'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = '编辑器走查'
const MD_REL = '总纲/00-总纲.md'
const BUTTON_MD_REL = '资料库/按钮走查.md'
const TXT_REL = '正文/0001-开端.txt'
const MIND_REL = '资料库/导图.mind'
const EMPTY_MIND_REL = '资料库/空导图.mind'
const TL_REL = '资料库/时间轴.tl'
const TIME_TL_REL = '资料库/编年.tl'
const EMPTY_TL_REL = '资料库/空时间轴.tl'
const CARD_DIR = '设计/角色设计'
const REL_REL = `${CARD_DIR}/角色关系图.rel`
const EMPTY_REL = `${CARD_DIR}/空图/空.rel`
/** 有效 64×64 PNG（纯色）：图片预览需要真实可解码的图，截断字节会走 @error 清空 img（MODE-05 用截断件只验路由） */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeklEQVR4nO3PUQkAIBTAwBfbOMYxliH8OITBAtzm7PV1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWPHYBm0EBwwUA//0AAAAASUVORK5CYII=',
  'base64',
)

const MD_CONTENT = [
  '# 总纲',
  '',
  '## 一、核心设定',
  '',
  '这是一段带有 **加粗** 与 *斜体* 的正文。',
  '',
  '- 列表项一',
  '- 列表项二',
  '',
  '| 列 A | 列 B |',
  '| --- | --- |',
  '| 1 | 2 |',
  '',
  '[示例链接](https://example.com)',
  '',
  '## 二、主要人物',
  '',
  '人物简介正文。',
  '',
].join('\n')

/** 工具栏逐按钮走查夹具：每行只用于一个用例，避免 toggle 语义（同一按钮二次点击剔除）互相干扰 */
const BUTTON_MD_CONTENT = [
  '# 按钮走查',
  '',
  '行一',
  '行二',
  '行三',
  '行四',
  '行五',
  '行六',
  '行七',
  '行八',
  '行九',
  '行十',
  '行十一',
  '行十二',
  '行十三',
  '行十四',
  '',
].join('\n')

const MIND_CONTENT = JSON.stringify({
  version: 1,
  title: '故事根',
  children: [
    { title: '起', children: [{ title: '甲一' }] },
    { title: '承' },
  ],
}, null, 2) + '\n'
const EMPTY_MIND_CONTENT = JSON.stringify({ version: 1, title: '', children: [] }, null, 2) + '\n'
const TL_CONTENT = JSON.stringify({
  version: 1,
  axis: 'chapter',
  items: [
    { id: 'e1', title: '早朝', time: '卯时', chapter: 1 },
    { id: 'e2', title: '夜宴', chapter: 3, endChapter: 4 },
    { id: 'e3', title: '待定位事件' },
  ],
}, null, 2) + '\n'
const TIME_TL_CONTENT = JSON.stringify({
  version: 1,
  axis: 'time',
  marks: [
    { id: 'm1', label: '天启元年' },
    { id: 'm2', label: '天启三年' },
  ],
  items: [
    { id: 'e1', title: '纪元开端', from: 'm1' },
  ],
}, null, 2) + '\n'
const EMPTY_TL_CONTENT = JSON.stringify({ version: 1, axis: 'chapter', items: [] }, null, 2) + '\n'
const CHENMO_CONTENT = [
  '---',
  'id: chen-mo',
  'name: 陈默',
  'role: 主角',
  'faction: 青云宗',
  'layout: { x: 120, y: 120 }',
  'relations:',
  '  - id: e-cb',
  '    to: bai-lu',
  '    stages:',
  '      - since: 1',
  '        type: 挚友',
  '      - since: 40',
  '        type: 仇敌',
  '---',
  '陈默，青云宗弟子。',
  '',
].join('\n')
const BAILU_CONTENT = [
  '---',
  'id: bai-lu',
  'name: 白鹭',
  'role: 女主',
  'layout: { x: 380, y: 220 }',
  'relations:',
  '  - id: e-cb',
  '    to: chen-mo',
  '    stages:',
  '      - since: 1',
  '        type: 挚友',
  '      - since: 40',
  '        type: 仇敌',
  '---',
  '白鹭，散修。',
  '',
].join('\n')
const UNREGISTERED_CONTENT = '尚未登记元数据的路人小传。\n'

let session: ElectronSession
let page: Page
const undoLabel = process.platform === 'darwin' ? '撤销（⌘+Z）' : '撤销（Ctrl+Z）'
const redoLabel = process.platform === 'darwin' ? '重做（⌘+⇧+Z）' : '重做（Ctrl+Shift+Z）'
let cwd = ''
/** 取证截图目录：logs/ 下（Playwright 的 test-results/ 每次运行起始会被清空，取证图留不下来） */
const evidenceDir = join(projectRoot, 'logs', 'editors-audit-evidence')

const novelDirOf = () => cwd

async function shot(name: string): Promise<void> {
  await closeAiPanel()
  await page.screenshot({ path: join(evidenceDir, `${name}.png`), animations: 'disabled' })
}

/** 收起右栏 AI 面板：截图与布局断言以「编辑器最大可视面」为准（对 AI 下指令用例会打开它） */
async function closeAiPanel(): Promise<void> {
  await closeAiPanelShared(page)
}

/** 经分区快捷导航 + 树节点打开文件（实现单一来源：helpers/editor-nav） */
async function openFromData(relPath: string, sectionLabel?: string): Promise<void> {
  await openWorkspaceFile(page, relPath, sectionLabel)
}

/** 收起底部版本抽屉（实现单一来源：helpers/editor-nav） */
async function collapseVersionDrawer(): Promise<void> {
  await collapseVersionDrawerShared(page)
}

/** token 解析值（探针元素经 var() 取色），与元素计算样式同域可直接比较 */
async function tokenColor(token: string, prop: 'color' | 'background-color' = 'background-color'): Promise<string> {
  return page.evaluate((args) => {
    const probe = document.createElement('div')
    probe.style.setProperty(args.prop === 'color' ? 'color' : 'background-color', `var(${args.token})`)
    document.body.appendChild(probe)
    const value = getComputedStyle(probe).getPropertyValue(args.prop)
    probe.remove()
    return value
  }, { token, prop })
}

async function computedColor(locator: Locator, prop: 'color' | 'background-color' | 'fill' = 'color'): Promise<string> {
  return locator.evaluate((el, styleProp) => getComputedStyle(el).getPropertyValue(styleProp), prop)
}

/** 读数稳定采样：标签与画布变换需同时连续三次不变才视为稳定（单次 evaluate 读取，避免多次往返）。
 *  markmap / Vue Flow 的缩放与取景都是过渡动画，且「挂载后的补取景」在标签首次更新前有一段
 *  标签恒为初始值的窗口——只比标签会把「过渡尚未开始」误判为稳定（曾据此读到 100% 而变换已是 1.75×） */
async function settledZoom(labelSelector: string, transformSelector: string): Promise<string> {
  const read = () => page.evaluate(
    (selectors) => {
      const label = document.querySelector(selectors.label)?.textContent ?? ''
      const element = document.querySelector(selectors.transform)
      const transform = element ? getComputedStyle(element).transform : ''
      return `${label}|${transform}`
    },
    { label: labelSelector, transform: transformSelector },
  )
  let last = ''
  let stable = 0
  for (let attempt = 0; attempt < 50; attempt++) {
    const snapshot = await read()
    if (snapshot === last) {
      stable += 1
      if (stable >= 3) return snapshot.slice(0, snapshot.indexOf('|'))
    } else {
      stable = 0
      last = snapshot
    }
    await page.waitForTimeout(100)
  }
  return last.slice(0, last.indexOf('|'))
}

/** 元素必须落在容器盒内的断言（UI 布局取证：不越界、不零尺寸） */
async function expectInside(inner: Locator, container: Locator, label: string): Promise<void> {
  const box = await inner.boundingBox()
  const outer = await container.boundingBox()
  expect(box, `${label} 应有尺寸`).not.toBeNull()
  expect(outer, `${label} 容器应有尺寸`).not.toBeNull()
  expect(box!.width, `${label} 宽度应大于 0`).toBeGreaterThan(0)
  expect(box!.height, `${label} 高度应大于 0`).toBeGreaterThan(0)
  expect(box!.x, `${label} 左缘不得溢出容器`).toBeGreaterThanOrEqual(outer!.x - 1)
  expect(box!.y, `${label} 上缘不得溢出容器`).toBeGreaterThanOrEqual(outer!.y - 1)
  expect(box!.x + box!.width, `${label} 右缘不得溢出容器`).toBeLessThanOrEqual(outer!.x + outer!.width + 1)
  expect(box!.y + box!.height, `${label} 下缘不得溢出容器`).toBeLessThanOrEqual(outer!.y + outer!.height + 1)
}

test.beforeAll(async () => {
  await mkdir(evidenceDir, { recursive: true })
  session = await launchElectronSession('editors-ui-audit')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, '资料库'), { recursive: true })
  await mkdir(join(cwd, '章纲'), { recursive: true })
  await mkdir(join(cwd, CARD_DIR, '空图'), { recursive: true })
  await writeFile(join(cwd, MD_REL), MD_CONTENT, 'utf-8')
  await writeFile(join(cwd, BUTTON_MD_REL), BUTTON_MD_CONTENT, 'utf-8')
  await writeFile(join(cwd, TXT_REL), '第一段：夜色像墨汁一样浸透了整条街道。\n第二段：他独自走在回家的路上。\n', 'utf-8')
  await writeFile(join(cwd, MIND_REL), MIND_CONTENT, 'utf-8')
  await writeFile(join(cwd, EMPTY_MIND_REL), EMPTY_MIND_CONTENT, 'utf-8')
  await writeFile(join(cwd, TL_REL), TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, TIME_TL_REL), TIME_TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, EMPTY_TL_REL), EMPTY_TL_CONTENT, 'utf-8')
  await writeFile(join(cwd, REL_REL), '{\n  "version": 1\n}\n', 'utf-8')
  await writeFile(join(cwd, EMPTY_REL), '{\n  "version": 1\n}\n', 'utf-8')
  await writeFile(join(cwd, `${CARD_DIR}/陈默.md`), CHENMO_CONTENT, 'utf-8')
  await writeFile(join(cwd, `${CARD_DIR}/白鹭.md`), BAILU_CONTENT, 'utf-8')
  await writeFile(join(cwd, `${CARD_DIR}/路人.md`), UNREGISTERED_CONTENT, 'utf-8')
  await writeFile(join(cwd, '章纲/0001-开端.md'), '# 第一章 开端\n', 'utf-8')
  await writeFile(join(cwd, '章纲/0004-转折.md'), '# 第四章 转折\n', 'utf-8')
  await writeFile(join(cwd, '资料库/插图.png'), PNG_BYTES)

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
  // 视觉取证视口：固定 1280x720（应用最小窗口），截图与布局断言只随代码变化
  await setViewport(session.app, page, VISUAL_VIEWPORT)
  await collapseVersionDrawer()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-01 目录树徽章与打开路由：五类编辑面各自挂载正确的编辑器
// ─────────────────────────────────────────────────────────────────────────────
test('EA-01: 五类编辑面打开路由与徽章（md/txt/mind/tl/rel）', async () => {
  const badges: Array<[string, string]> = [
    [MD_REL, 'MD'],
    [TXT_REL, 'TXT'],
    [MIND_REL, 'MIND'],
    [TL_REL, 'TL'],
    [REL_REL, 'REL'],
  ]
  for (const [rel, badge] of badges) {
    await openFromData(rel, sectionFor(rel))
    await expect(page.locator(`.file-tree-node[data-tree-path="${rel}"] .ink-doc-badge`)).toHaveText(badge)
  }
  await openFromData(MD_REL, '总纲')
  await expect(page.locator('.editor-canvas')).toBeVisible()
  await openFromData(TXT_REL, '正文')
  await expect(page.locator('.editor-canvas')).toBeVisible()
  await openFromData(MIND_REL)
  await expect(page.locator('.mindmap-editor')).toBeVisible()
  await openFromData(TL_REL)
  await expect(page.locator('.timeline-editor')).toBeVisible()
  await openFromData(REL_REL, '设计')
  await expect(page.locator('.cgraph-editor')).toBeVisible()
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-02 Markdown 编辑器：工具栏按钮逐个点击（含此前未覆盖的六个按钮）+ 大纲/右键菜单 + 截图
// ─────────────────────────────────────────────────────────────────────────────
test('EA-02: Markdown 工具栏全按钮点击、视图切换、保存与大纲面板', async () => {
  await openFromData(BUTTON_MD_REL)
  await collapseVersionDrawer()
  await closeAiPanel()
  await expect(page.locator('.canvas-codemirror .cm-content')).toBeVisible()
  const toolbar = page.locator('.editor-toolbar')
  const content = page.locator('.canvas-codemirror .cm-content')
  const disk = async (): Promise<string> => readFile(join(cwd, BUTTON_MD_REL), 'utf-8')
  const diskHas = (needle: string) => expect.poll(disk, { timeout: 10_000 }).toContain(needle)
  /** 选中整行（点击行文本 → Home → Shift+End），供格式按钮以选区为输入 */
  const selectLine = async (text: string) => {
    await page.locator('.cm-line').filter({ hasText: new RegExp(`^${text}$`) }).first().click()
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
  }
  /** 点格式按钮：宽容器直接点；窄容器（≤1000px，「更多」下拉形态）经下拉点同名项 */
  const clickFormatButton = async (label: string) => {
    const chip = toolbar.locator(`button[aria-label="${label}"]`)
    if (await chip.isVisible().catch(() => false)) {
      await chip.click()
      return
    }
    await toolbar.locator('button[aria-label="更多格式"]').click()
    await page.locator('.n-dropdown-option').filter({ hasText: label }).first().click()
  }

  // 前置：编辑面（视图切换的「编辑」）
  await toolbar.locator('.view-switch').getByRole('button', { name: '编辑' }).click()

  // 1) 标题下拉：带选区选择「标题 2」；仅光标（无选区）选择「标题 3」同样给当前行加标题
  await selectLine('行一')
  await toolbar.locator('button[aria-label="标题级别"]').click()
  await page.locator('.n-dropdown-option').filter({ hasText: '标题 2' }).first().click()
  await diskHas('## 行一')
  await page.locator('.cm-line').filter({ hasText: /^行十三$/ }).first().click()
  await toolbar.locator('button[aria-label="标题级别"]').click()
  await page.locator('.n-dropdown-option').filter({ hasText: '标题 3' }).first().click()
  await diskHas('### 行十三')

  // 2) 行内格式按钮：加粗 / 斜体 / 下划线 / 删除线 / 行内代码
  const inlineCases = [
    { line: '行二', label: '加粗', result: '**行二**' },
    { line: '行三', label: '斜体', result: '*行三*' },
    { line: '行四', label: '下划线', result: '<u>行四</u>' },
    { line: '行五', label: '删除线', result: '~~行五~~' },
    { line: '行六', label: '行内代码', result: '`行六`' },
  ]
  for (const item of inlineCases) {
    await selectLine(item.line)
    await clickFormatButton(item.label)
    await diskHas(item.result)
  }

  // 3) 块级格式按钮：引用 / 无序列表 / 有序列表 / 任务列表
  const blockCases = [
    { line: '行七', label: '引用', result: '> 行七' },
    { line: '行八', label: '无序列表', result: '- 行八' },
    { line: '行九', label: '有序列表', result: '1. 行九' },
    { line: '行十', label: '任务列表', result: '- [ ] 行十' },
  ]
  for (const item of blockCases) {
    await selectLine(item.line)
    await clickFormatButton(item.label)
    await diskHas(item.result)
  }

  // 4) 代码块与分割线：选中行 → 围栏包裹 / 选区替换为分割线
  await selectLine('行十一')
  await clickFormatButton('代码块')
  await diskHas('```\n行十一\n\n```')
  await selectLine('行十二')
  await clickFormatButton('分割线')
  await diskHas('\n---\n')

  // 5) 链接与图片：选中行作链接文字 / 图片 alt
  await selectLine('行十四')
  await clickFormatButton('链接')
  await diskHas('[行十四]()')
  await content.click()
  await page.keyboard.press('Control+End')
  await clickFormatButton('图片')
  await diskHas('![]()')

  // 6) 表格可视化选择器：点 3 行 2 列 → GFM 表格骨架
  await content.click()
  await page.keyboard.press('Control+End')
  await clickFormatButton('表格')
  const picker = page.locator('.table-picker-modal')
  await expect(picker).toBeVisible()
  // 指针移到读数栏（网格之外）：读数归位为初始占位，避免上一次点击落点悬停在某格上
  await picker.locator('.table-picker-value').hover()
  await expect(picker.locator('.table-picker-value')).toHaveText('—')
  await picker.locator('button[aria-label="3 行 2 列"]').hover()
  await expect(picker.locator('.table-picker-value')).toHaveText('3 × 2')
  await picker.locator('button[aria-label="3 行 2 列"]').click()
  await expect(picker).toBeHidden()
  await diskHas('| --- | --- |')

  // 7) 视图切换三态（编辑/分屏/预览）
  await toolbar.locator('.view-switch').getByRole('button', { name: '预览' }).click()
  await expect(page.locator('.markdown-preview')).toBeVisible()
  await expect(page.locator('.markdown-preview')).toContainText('按钮走查')
  await toolbar.locator('.view-switch').getByRole('button', { name: '分屏' }).click()
  await expect(page.locator('.canvas-divider')).toBeVisible()
  await toolbar.locator('.view-switch').getByRole('button', { name: '编辑' }).click()
  await expect(page.locator('.canvas-divider')).toHaveCount(0)

  // 8) 保存按钮：落盘后保存状态徽章回「已保存」（磁盘文本即编辑器内容）
  const marker = `保存校验-${Date.now()}`
  await content.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type(`\n${marker}`)
  await toolbar.locator('button[aria-label="保存"]').click()
  await diskHas(marker)

  // 9) 大纲面板：§ 指示器展开 → 点击条目跳转 → 关闭按钮收起
  await page.locator('.outline-indicator').click()
  await expect(page.locator('.outline-panel')).toBeVisible()
  await expect(page.locator('.outline-item').first()).toContainText('按钮走查')
  await page.locator('.outline-item').last().click()
  await page.locator('.outline-close').click()
  await expect(page.locator('.outline-panel')).toHaveCount(0)

  // 10) 编辑器右键菜单：非正文文件全项存在（文章重写按目录门控，正文之外不出现）+ 「查找替换」真实打开搜索面板
  await content.click()
  await content.click({ button: 'right' })
  const menu = page.locator('.editor-context-menu')
  await expect(menu).toBeVisible()
  for (const label of ['剪切', '复制', '粘贴', '全选', 'AI 操作', '查找替换', '在文件树中定位']) {
    await expect(menu.getByRole('menuitem', { name: label })).toHaveCount(1)
  }
  await expect(menu.getByRole('menuitem', { name: '文章重写…' })).toHaveCount(0)
  await menu.getByRole('menuitem', { name: '查找替换' }).click()
  await expect(page.locator('.cm-panel')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.cm-panel')).toBeHidden()

  // 11) 状态栏：字数/行数/保存态
  const status = page.locator('.editor-status-bar')
  await expect(status).toBeVisible()
  await expect(status.locator('.status-lines')).toContainText('行')
  await expect(status.locator('.save-state')).toBeVisible()

  await shot('ea-02-markdown-editor')
})

test('EA-03: TXT 编辑面无 Markdown 工具栏，保存与状态栏可用', async () => {
  await openFromData(TXT_REL, '正文')
  await collapseVersionDrawer()
  await expect(page.locator('.canvas-codemirror .cm-content')).toBeVisible()
  await expect(page.locator('.editor-toolbar .md-chip')).toHaveCount(0)
  await expect(page.locator('.editor-toolbar .view-switch')).toHaveCount(0)
  const marker = `纯文本校验-${Date.now()}`
  const content = page.locator('.canvas-codemirror .cm-content')
  await content.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type(marker)
  await page.locator('.editor-toolbar button[aria-label="保存"]').click()
  await expect.poll(async () => readFile(join(cwd, TXT_REL), 'utf-8'), { timeout: 10_000 }).toContain(marker)
  // 正文文件的编辑器右键菜单含「文章重写…」（按目录门控：仅正文/ 下出现）
  await content.click({ button: 'right' })
  const menu = page.locator('.editor-context-menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '文章重写…' })).toHaveCount(1)
  // 菜单挡住编辑区：Escape 收起后再继续（点击菜单外也可，但 Escape 是明确契约）
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  // 图片只读预览面（“等等”编辑面之一）：点击 png 打开预览标签且无工具栏；
  // 缩放模式两按钮切换（适应窗口 / 原始尺寸）
  await openFromData('资料库/插图.png')
  await expect(page.locator('.image-preview')).toBeVisible()
  await expect(page.locator('.editor-toolbar')).toHaveCount(0)
  // 真实解码（naturalWidth > 0）：预览不是只挂了个 img 标签
  await expect.poll(() => page.locator('.image-content').evaluate(img => (img as HTMLImageElement).naturalWidth), { timeout: 10_000 }).toBeGreaterThan(0)
  const actualBtn = page.locator('.image-zoom-switch').getByRole('button', { name: '原始尺寸' })
  const containBtn = page.locator('.image-zoom-switch').getByRole('button', { name: '适应窗口' })
  await expect(containBtn).toHaveClass(/active/)
  await actualBtn.click()
  await expect(actualBtn).toHaveClass(/active/)
  await expect(page.locator('.image-content')).toHaveClass(/is-actual/)
  await containBtn.click()
  await expect(page.locator('.image-content')).not.toHaveClass(/is-actual/)
  const image = page.locator('.image-content')
  const stage = page.locator('.image-stage')
  const [fitBox, stageBox] = await Promise.all([image.boundingBox(), stage.boundingBox()])
  expect(fitBox).not.toBeNull()
  expect(stageBox).not.toBeNull()
  expect(fitBox!.width).toBeLessThanOrEqual(stageBox!.width)
  expect(fitBox!.height).toBeLessThanOrEqual(stageBox!.height)
  await page.getByRole('button', { name: '放大图片' }).click()
  await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBeGreaterThan(fitBox!.width)
  const expandedWidth = (await image.boundingBox())?.width ?? 0
  await page.getByRole('button', { name: '缩小图片' }).click()
  await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBeLessThan(expandedWidth)
  await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBeGreaterThan(0)
  await shot('ea-03-txt-and-image')
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-04 思维导图：头部每个按钮、节点编辑器、右键菜单全项、空态、源码面三键
// ─────────────────────────────────────────────────────────────────────────────
test('EA-04: 思维导图全按钮走查（缩放/折叠/撤销重做/保存/菜单/空态/源码面）', async () => {
  await openFromData(MIND_REL)
  await collapseVersionDrawer()
  const editor = page.locator('.mindmap-editor')
  await expect(editor).toBeVisible()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(4)

  // 1) 缩放四按钮：放大改变读数、实际大小归一 100%、缩小离开 100%、适应画布给出取景比例
  //    （markmap 缩放/取景是过渡动画：读数采样须等稳定，不做「放大后缩小回原值」的对称断言）
  const zoomBefore = await settledZoom('.mindmap-zoom-level', '.mindmap-canvas svg > g')
  await page.locator('.mindmap-zoom-btn[aria-label="放大"]').click()
  expect(await settledZoom('.mindmap-zoom-level', '.mindmap-canvas svg > g')).not.toBe(zoomBefore)
  await page.locator('.mindmap-zoom-btn[aria-label="实际大小"]').click()
  expect(await settledZoom('.mindmap-zoom-level', '.mindmap-canvas svg > g')).toBe('100%')
  await page.locator('.mindmap-zoom-btn[aria-label="缩小"]').click()
  expect(await settledZoom('.mindmap-zoom-level', '.mindmap-canvas svg > g')).not.toBe('100%')
  await page.locator('.mindmap-zoom-btn[aria-label="适应画布"]').click()
  expect(await settledZoom('.mindmap-zoom-level', '.mindmap-canvas svg > g')).toMatch(/^\d+%$/)

  // 2) 折叠全部 / 展开全部（视图操作不落盘）
  const beforeFold = await readFile(join(cwd, MIND_REL), 'utf-8')
  await page.getByRole('button', { name: '折叠全部' }).click()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(3)
  await page.getByRole('button', { name: '展开全部' }).click()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(4)
  expect(await readFile(join(cwd, MIND_REL), 'utf-8')).toBe(beforeFold)

  // 3) 节点编辑器：双击打开 → 取消不改盘；再开 → 确定改名落盘
  const rootTitle = page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: '故事根' }) }).first().locator('span.ink-mm-title')
  await rootTitle.dblclick()
  const nodeEditor = page.locator('.mindmap-node-editor')
  await expect(nodeEditor).toBeVisible()
  await nodeEditor.locator('input').fill('不应生效的名字')
  await nodeEditor.getByRole('button', { name: '取消' }).click()
  await expect(nodeEditor).toBeHidden()
  expect(await readFile(join(cwd, MIND_REL), 'utf-8')).toContain('故事根')
  await rootTitle.dblclick()
  await nodeEditor.locator('input').fill('走查根')
  await nodeEditor.getByRole('button', { name: '确定' }).click()
  await expect.poll(async () => (JSON.parse(await readFile(join(cwd, MIND_REL), 'utf-8')) as { title: string }).title, { timeout: 10_000 }).toBe('走查根')

  // 4) 撤销/重做按钮（画布面）：改名后撤销恢复，重做再复原
  await expect(page.locator(`.mindmap-chip[aria-label="${undoLabel}"]`)).toBeEnabled()
  await page.locator(`.mindmap-chip[aria-label="${undoLabel}"]`).click()
  await expect.poll(async () => (JSON.parse(await readFile(join(cwd, MIND_REL), 'utf-8')) as { title: string }).title, { timeout: 10_000 }).toBe('故事根')
  await page.locator(`.mindmap-chip[aria-label="${redoLabel}"]`).click()
  await expect.poll(async () => (JSON.parse(await readFile(join(cwd, MIND_REL), 'utf-8')) as { title: string }).title, { timeout: 10_000 }).toBe('走查根')

  // 4.5) 键盘可达性：鼠标点选节点后焦点必须收进编辑器根（节点 mousedown 被 preventDefault，
  //      浏览器焦点修复被跳过——不显式聚焦则 Tab/Enter/方向键/Delete 在鼠标点选后整体失效）；
  //      以真实按键闭环验证：Tab 加子节点 → 命名 → Delete 删掉，文档回到逐字节一致
  const beforeKeyboard = await readFile(join(cwd, MIND_REL), 'utf-8')
  const chengTitle = page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: '承' }) }).first().locator('span.ink-mm-title')
  await chengTitle.click()
  await expect.poll(async () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.className ?? '')).toContain('mindmap-editor')
  await page.keyboard.press('Tab')
  await expect(nodeEditor).toBeVisible()
  await nodeEditor.locator('input').fill('键盘可达性节点')
  await nodeEditor.getByRole('button', { name: '确定' }).click()
  await expect(page.locator('.mindmap-editor')).toContainText('键盘可达性节点', { timeout: 10_000 })
  await page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: '键盘可达性节点' }) }).first().locator('span.ink-mm-title').click()
  await page.keyboard.press('Delete')
  await expect(page.locator('.mindmap-editor')).not.toContainText('键盘可达性节点', { timeout: 10_000 })
  await page.locator('.mindmap-chip').filter({ hasText: /^保存$/ }).click()
  await expect.poll(async () => readFile(join(cwd, MIND_REL), 'utf-8'), { timeout: 10_000 }).toBe(beforeKeyboard)

  // 5) 右键节点菜单：全项存在，逐项可用性符合语义（根节点的兄弟/上移/下移禁用）
  const nodeTitle = (title: string) => page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: title }) }).first().locator('span.ink-mm-title')
  await nodeTitle('走查根').click({ button: 'right' })
  const menu = page.locator('.mindmap-menu')
  await expect(menu).toBeVisible()
  for (const label of ['编辑节点', '添加子节点', '添加兄弟节点', '添加上级节点', '上移', '下移', '折叠该节点', '删除子树', '对 AI 下指令']) {
    await expect(menu.getByRole('menuitem', { name: label })).toHaveCount(1)
  }
  await expect(menu.getByRole('menuitem', { name: '添加兄弟节点' })).toBeDisabled()
  await expect(menu.getByRole('menuitem', { name: '添加上级节点' })).toBeDisabled()
  await expect(menu.getByRole('menuitem', { name: '添加子节点' })).toBeEnabled()
  // 折叠该节点 → 子树隐藏；再右键展开恢复
  await menu.getByRole('menuitem', { name: '折叠该节点' }).click()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(1)
  await nodeTitle('走查根').click({ button: 'right' })
  await page.locator('.mindmap-menu').getByRole('menuitem', { name: '展开该节点' }).click()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBe(4)

  // 6) 右键节点「添加子节点」→ 就地命名落盘；菜单「对 AI 下指令」预填右侧输入
  await nodeTitle('承').click({ button: 'right' })
  await page.locator('.mindmap-menu').getByRole('menuitem', { name: '添加子节点' }).click()
  await expect(nodeEditor).toBeVisible()
  await nodeEditor.locator('input').fill('菜单子节点')
  await nodeEditor.getByRole('button', { name: '确定' }).click()
  await expect.poll(async () => JSON.stringify(JSON.parse(await readFile(join(cwd, MIND_REL), 'utf-8'))), { timeout: 10_000 }).toContain('菜单子节点')
  await nodeTitle('承').click({ button: 'right' })
  await page.locator('.mindmap-menu').getByRole('menuitem', { name: '对 AI 下指令' }).click()
  await expect(page.locator('.workspace-panel')).toHaveClass(/open/)
  await expect(page.locator('.workspace-panel .chat-input textarea')).toHaveValue(/修改思维导图/)

  // 7) 右键空白菜单：全项存在（添加根级节点/展开全部/折叠全部/适应画布）
  await page.locator('.mindmap-svg').click({ position: { x: 8, y: 8 }, button: 'right' })
  const canvasMenu = page.locator('.mindmap-menu')
  await expect(canvasMenu).toBeVisible()
  for (const label of ['添加根级节点', '展开全部', '折叠全部', '适应画布']) {
    await expect(canvasMenu.getByRole('menuitem', { name: label })).toHaveCount(1)
  }
  await canvasMenu.getByRole('menuitem', { name: '适应画布' }).click()
  await expect(canvasMenu).toHaveCount(0)

  // 8) 保存按钮：结构变更后点保存 → 状态回「已保存」
  await page.locator('.mindmap-chip').filter({ hasText: /^保存$/ }).click()
  await expect(page.locator('.mindmap-save-state')).toHaveText('已保存', { timeout: 10_000 })

  await shot('ea-04-mindmap-light')

  // 9) 源码面：三按钮 + 撤销/重做隐藏（画布态控件）+ 非法 JSON 阻断
  await page.locator('.mindmap-mode-switch').getByRole('button', { name: '源码' }).click()
  await expect(page.locator('.json-source-pane')).toBeVisible()
  await expect(page.locator(`.mindmap-chip[aria-label="${undoLabel}"]`)).toHaveCount(0)
  const sourceEditor = page.locator('.json-source-editor .cm-content')
  await sourceEditor.click()
  await page.keyboard.press('Control+A')
  const original = await readFile(join(cwd, MIND_REL), 'utf-8')
  await page.keyboard.insertText('{ 坏掉的 JSON')
  await expect(page.locator('.json-source-notice')).toContainText('JSON 语法错误')
  await expect(page.locator('.json-source-foot').getByRole('button', { name: '保存' })).toBeDisabled()
  await expect(page.locator('.json-source-foot').getByRole('button', { name: '应用并返回导图' })).toBeDisabled()
  // 放弃草稿：恢复基线（合法 JSON 重新可见）
  await page.locator('.json-source-foot').getByRole('button', { name: '放弃草稿' }).click()
  await expect(page.locator('.json-source-notice')).toHaveCount(0)
  await expect(sourceEditor).toContainText('"version": 1')
  expect(await readFile(join(cwd, MIND_REL), 'utf-8')).toBe(original)
  // 应用并返回导图：合法态返回画布面
  await page.locator('.json-source-foot').getByRole('button', { name: '应用并返回导图' }).click()
  await expect(page.locator('.mindmap-svg')).toBeVisible()
  await expect(page.locator(`.mindmap-chip[aria-label="${undoLabel}"]`)).toHaveCount(1)

  // 10) 空态：空导图 → 添加第一个节点
  await openFromData(EMPTY_MIND_REL)
  await collapseVersionDrawer()
  await expect(page.locator('.mindmap-empty')).toBeVisible()
  await expect(page.locator('.mindmap-empty')).toContainText('从零画第一笔')
  await page.getByRole('button', { name: '添加第一个节点' }).click()
  await expect(nodeEditor).toBeVisible()
  await nodeEditor.locator('input').fill('首节点')
  await nodeEditor.getByRole('button', { name: '确定' }).click()
  await expect.poll(async () => JSON.stringify(JSON.parse(await readFile(join(cwd, EMPTY_MIND_REL), 'utf-8'))), { timeout: 10_000 }).toContain('首节点')
  await expect(page.locator('.mindmap-empty')).toHaveCount(0)

  await shot('ea-04-mindmap-empty-filled')
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-05 时间轴：头部每个按钮、刻度面板全按钮、检查器全按钮、右键菜单全项、空态、源码面
// ─────────────────────────────────────────────────────────────────────────────
test('EA-05: 时间轴全按钮走查（视图切换/刻度面板/检查器/菜单/空态/源码面）', async () => {
  await openFromData(TL_REL)
  await collapseVersionDrawer()
  const editor = page.locator('.timeline-editor')
  await expect(editor).toBeVisible()
  await expect(page.locator('.tl-item')).toHaveCount(2)
  // 未定位事件进停靠条
  await expect(page.locator('.tl-dock')).toContainText('待定位事件')

  // 1) 缩放按钮：缩放读数变化 + 适应宽度
  const zoomLabel = page.locator('.timeline-zoom-level')
  await expect(zoomLabel).toContainText('100%')
  await page.locator('.timeline-zoom-btn[aria-label="放大"]').click()
  await expect(zoomLabel).not.toContainText('100%')
  await page.locator('.timeline-zoom-btn[aria-label="缩小"]').click()
  await expect(zoomLabel).toContainText('100%', { timeout: 10_000 })
  await page.locator('.timeline-zoom-btn[aria-label="适应宽度"]').click()
  await expect(zoomLabel).toContainText('%')
  await page.locator('.timeline-zoom-btn[aria-label="放大"]').click()
  await expect(zoomLabel).not.toContainText('100%')

  // 2) ＋事件：新增未定位事件（停靠条计数 +1）；删除；撤销/重做按钮闭环
  const dockChips = page.locator('.tl-dock-chip')
  const pendingBefore = await dockChips.count()
  await page.getByRole('button', { name: '＋ 事件' }).click()
  await expect(dockChips).toHaveCount(pendingBefore + 1, { timeout: 10_000 })
  await expect(page.locator(`.timeline-chip[aria-label="${undoLabel}"]`)).toBeEnabled()
  await page.locator(`.timeline-chip[aria-label="${undoLabel}"]`).click()
  await expect(dockChips).toHaveCount(pendingBefore, { timeout: 10_000 })
  await page.locator(`.timeline-chip[aria-label="${redoLabel}"]`).click()
  await expect(dockChips).toHaveCount(pendingBefore + 1, { timeout: 10_000 })
  await page.locator(`.timeline-chip[aria-label="${undoLabel}"]`).click()
  await expect(dockChips).toHaveCount(pendingBefore, { timeout: 10_000 })

  // 3) 检查器：选中条目 → 全字段可编辑 + 按钮齐全；定位到章纲跳转
  //    注意：适应宽度后槽宽收窄（fitSlotWidth），单槽条目的标题会被徽标挤成 0 宽——
  //    选择用条目右缘落点（绕过左侧徽标，不触发章纲跳转），不依赖标题 span 可见
  const selectItem = async (index: number, button: 'left' | 'right' = 'left') => {
    const item = page.locator('.tl-item').nth(index)
    const box = await item.boundingBox()
    await item.click({ button, position: { x: Math.max(4, (box?.width ?? 40) - 6), y: (box?.height ?? 30) / 2 } })
  }
  await selectItem(0)
  // 键盘可达性：鼠标点选条目后焦点落在画布容器（tabindex=0），←/→/Shift+← 等加速键可直接使用
  await expect.poll(async () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.className ?? '')).toContain('tl-canvas')
  const inspector = page.locator('.timeline-inspector')
  await expect(inspector).toBeVisible()
  await expect(inspector).toContainText('当前锚点：第1章')
  await inspector.locator('.timeline-field', { hasText: '标题' }).locator('input').fill('早朝改')
  await inspector.locator('.timeline-field', { hasText: '时间短语' }).locator('input').fill('清晨')
  await expect.poll(async () => readFile(join(cwd, TL_REL), 'utf-8'), { timeout: 10_000 }).toContain('早朝改')
  await expect.poll(async () => readFile(join(cwd, TL_REL), 'utf-8'), { timeout: 10_000 }).toContain('清晨')
  // 章号草稿：非法值被拒绝（提示 + 回退原值）——字段走 @change 提交，fill 后需失焦触发
  const startInput = inspector.locator('.timeline-field', { hasText: '起始章号' }).locator('input')
  await startInput.fill('0')
  await startInput.blur()
  await expect(page.locator('.n-message').filter({ hasText: '章号必须是 1 起的整数' })).toBeVisible({ timeout: 5_000 })
  await expect(startInput).toHaveValue('1', { timeout: 5_000 })
  // 「定位到章纲」按钮 → 打开章纲文件标签
  await inspector.getByRole('button', { name: '定位到章纲' }).click()
  await expect(page.locator('.file-tab.active')).toContainText('0001-开端.md', { timeout: 10_000 })
  await openFromData(TL_REL)
  await selectItem(0)
  // 「移入未定位」→ 停靠条 +1，条目从画布消失
  await inspector.getByRole('button', { name: '移入未定位' }).click()
  await expect(page.locator('.tl-item')).toHaveCount(1, { timeout: 10_000 })
  await expect(page.locator('.tl-dock')).toContainText('早朝改')
  // 「对 AI 下指令」预填对话
  await page.locator('.tl-dock-chip').first().click()
  await inspector.getByRole('button', { name: '对 AI 下指令' }).click()
  await expect(page.locator('.workspace-panel')).toHaveClass(/open/)
  await expect(page.locator('.workspace-panel .chat-input textarea')).toHaveValue(/修改时间轴/)
  // 「删除事件」→ 磁盘中移除（dock 选中项）
  const itemCount = await page.locator('.tl-item').count()
  await inspector.getByRole('button', { name: '删除事件' }).click()
  const deleteEventDialog = page.locator('.n-dialog').filter({ hasText: '删除事件' })
  await expect(deleteEventDialog).toBeVisible()
  await deleteEventDialog.getByRole('button', { name: '删除' }).click()
  await expect(deleteEventDialog).toBeHidden()
  await expect(page.locator('.tl-dock-chip').filter({ hasText: '早朝改' })).toHaveCount(0, { timeout: 10_000 })
  expect(await page.locator('.tl-item').count()).toBe(itemCount)

  // 4) 右键条目菜单与空白菜单
  await selectItem(0, 'right')
  const itemMenu = page.locator('.timeline-menu')
  await expect(itemMenu).toBeVisible()
  for (const label of ['定位到章纲', '移入未定位', '对 AI 下指令', '删除事件']) {
    await expect(itemMenu.getByRole('menuitem', { name: label })).toHaveCount(1)
  }
  await itemMenu.getByRole('menuitem', { name: '移入未定位' }).click()
  await expect(page.locator('.tl-item')).toHaveCount(itemCount - 1, { timeout: 10_000 })
  await page.locator('.tl-lanes').click({ position: { x: 30, y: 8 }, button: 'right' })
  await expect(itemMenu).toBeVisible()
  await expect(itemMenu.getByRole('menuitem', { name: '在此新增事件' })).toHaveCount(1)
  await expect(itemMenu.getByRole('menuitem', { name: '适应宽度' })).toHaveCount(1)
  await itemMenu.getByRole('menuitem', { name: '在此新增事件' }).click()
  await expect.poll(async () => readFile(join(cwd, TL_REL), 'utf-8'), { timeout: 10_000 }).toContain('新事件')

  // 5) 保存按钮
  await page.locator('.timeline-chip').filter({ hasText: /^保存$/ }).click()
  await expect(page.locator('.timeline-save-state')).toHaveText('已保存', { timeout: 10_000 })

  await shot('ea-05-timeline-chapter-axis')

  // 6) 编年视图：切视图 → 刻度面板管理（添加/上移/改名/删除）
  //    视图切换是纯读法（不写盘）；编年视图无刻度时自动打开刻度面板（marks 为空时）
  await page.locator('.timeline-view-switch').getByRole('button', { name: '编年视图' }).click()
  await expect(page.locator('.tl-marks-trigger')).toBeVisible()
  const marks = page.locator('.tl-marks-panel')
  await expect(marks).toBeVisible()
  const addMark = async (label: string) => {
    await marks.getByPlaceholder('新刻度名称，如 天启三年').fill(label)
    await marks.getByRole('button', { name: '添加刻度' }).click()
  }
  await addMark('天启元年')
  await expect(marks.locator('.tl-mark-row')).toHaveCount(1, { timeout: 10_000 })
  await addMark('天启三年')
  await expect(marks.locator('.tl-mark-row')).toHaveCount(2, { timeout: 10_000 })
  // 上移/下移：首行 ↑ 禁用、末行 ↓ 禁用
  await expect(marks.locator('.tl-mark-row').first().getByRole('button', { name: '上移刻度' })).toBeDisabled()
  await expect(marks.locator('.tl-mark-row').last().getByRole('button', { name: '下移刻度' })).toBeDisabled()
  await marks.locator('.tl-mark-row').last().getByRole('button', { name: '上移刻度' }).click()
  await expect.poll(async () => readFile(join(cwd, TL_REL), 'utf-8'), { timeout: 10_000 }).toMatch(/"天启三年"[\s\S]*"天启元年"/)
  // 改名（Enter 提交）
  const firstMarkInput = marks.locator('.tl-mark-row').first().locator('.tl-mark-input')
  await firstMarkInput.fill('天启三年·改')
  await firstMarkInput.press('Enter')
  await expect.poll(async () => readFile(join(cwd, TL_REL), 'utf-8'), { timeout: 10_000 }).toContain('天启三年·改')
  // 删除刻度（新增第三个后删除；无引用不弹确认）
  await addMark('待删刻度')
  await expect(marks.locator('.tl-mark-row')).toHaveCount(3, { timeout: 10_000 })
  await marks.locator('.tl-mark-row').last().getByRole('button', { name: '删除刻度' }).click()
  await expect(marks.locator('.tl-mark-row')).toHaveCount(2, { timeout: 10_000 })
  await expect.poll(async () => readFile(join(cwd, TL_REL), 'utf-8'), { timeout: 10_000 }).not.toContain('待删刻度')

  // 7) 编年视图检查器：右键空白新增时间锚定条目 → 起止刻度选择
  await page.locator('.tl-lanes').click({ position: { x: 30, y: 8 }, button: 'right' })
  await expect(itemMenu).toBeVisible()
  await expect(itemMenu.getByRole('menuitem', { name: '管理时间刻度' })).toHaveCount(1)
  await itemMenu.getByRole('menuitem', { name: '在此新增事件' }).click()
  await expect(page.locator('.tl-item')).toHaveCount(1, { timeout: 10_000 })
  await selectItem(0)
  await expect(inspector).toBeVisible()
  const fromSelect = inspector.locator('select.timeline-input').first()
  await expect(fromSelect).toBeVisible()
  const optionCount = await fromSelect.locator('option').count()
  expect(optionCount).toBeGreaterThanOrEqual(3)
  await fromSelect.selectOption({ index: 2 })
  await expect.poll(async () => readFile(join(cwd, TL_REL), 'utf-8'), { timeout: 10_000 }).toContain('"from"')
  // 结束刻度：早于起始刻度被拒绝（提示 + 回退）
  const toSelect = inspector.locator('select.timeline-input').nth(1)
  await toSelect.selectOption({ index: 1 })
  await expect(page.locator('.n-message').filter({ hasText: '结束刻度不能早于起始刻度' })).toBeVisible({ timeout: 5_000 })
  await expect(toSelect).toHaveValue('', { timeout: 5_000 })
  // 关闭刻度面板：Esc 收起（面板自切轴起保持打开）
  await expect(marks).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(marks).toBeHidden()
  await shot('ea-05-timeline-time-axis')

  // 8) 源码面三键（画布态控件撤销/重做隐藏）
  await page.locator('.timeline-mode-switch').getByRole('button', { name: '源码' }).click()
  await expect(page.locator('.json-source-pane')).toBeVisible()
  await expect(page.locator(`.timeline-chip[aria-label="${undoLabel}"]`)).toHaveCount(0)
  const sourceFoot = page.locator('.json-source-foot')
  await expect(sourceFoot.getByRole('button', { name: '保存' })).toBeEnabled()
  await expect(sourceFoot.getByRole('button', { name: '应用并返回画布' })).toBeEnabled()
  await sourceFoot.getByRole('button', { name: '放弃草稿' }).click()
  await expect(page.locator('.json-source-notice')).toHaveCount(0)
  await sourceFoot.getByRole('button', { name: '应用并返回画布' }).click()
  await expect(page.locator('.tl-canvas')).toBeVisible()

  // 9) 空态：章节视图空时间轴 → 添加第一个事件；切编年视图 → 空刻度提示与添加刻度入口
  await openFromData(EMPTY_TL_REL)
  await collapseVersionDrawer()
  await expect(page.locator('.timeline-empty')).toBeVisible()
  await expect(page.locator('.timeline-empty-actions').getByRole('button', { name: '添加时间刻度' })).toHaveCount(1)
  // 切到编年视图：空刻度提示层 + 空态「添加时间刻度」按钮打开刻度面板
  await page.locator('.timeline-view-switch').getByRole('button', { name: '编年视图' }).click()
  await expect(page.locator('.tl-canvas-hint')).toBeVisible()
  await expect(page.locator('.tl-canvas-hint')).toContainText('编年视图还没有刻度')
  await page.locator('.timeline-empty-actions').getByRole('button', { name: '添加时间刻度' }).click()
  await expect(page.locator('.tl-marks-panel')).toBeVisible()
  await page.locator('.tl-marks-panel').getByPlaceholder('新刻度名称，如 天启三年').fill('创世')
  await page.locator('.tl-marks-panel').getByRole('button', { name: '添加刻度' }).click()
  await expect(page.locator('.tl-mark-row')).toHaveCount(1, { timeout: 10_000 })
  await page.keyboard.press('Escape')
  // 空态「添加第一个事件」→ 停靠条出现未定位条目
  await page.locator('.timeline-empty-actions').getByRole('button', { name: '添加第一个事件' }).click()
  await expect(page.locator('.tl-dock-chip')).toHaveCount(1, { timeout: 10_000 })
  await expect(page.locator('.tl-dock')).toContainText('未定位事件')
  await shot('ea-05-timeline-empty')

  // 10) 视图记忆按文件：主线文件重新打开先按上次记忆落在编年视图，切回章节视图（后续走查按章节视图走）
  await openFromData(TL_REL)
  // 等读盘完成（保存钮以 stamp 就绪解除禁用）后再点视图切换：读盘回调会按视图记忆重设 view，
  // 过早点击会被后到的读盘结果覆盖成旧视图
  const timelineSaveBtn = page.locator('.timeline-header .timeline-chip').filter({ hasText: /^保存$/ })
  await expect(timelineSaveBtn).toBeEnabled({ timeout: 10_000 })
  const chapterViewBtn = page.locator('.timeline-view-switch').getByRole('button', { name: '章节视图' })
  await expect(chapterViewBtn).toHaveAttribute('aria-pressed', 'false', { timeout: 5_000 })
  await chapterViewBtn.click()
  await expect(chapterViewBtn).toHaveAttribute('aria-pressed', 'true')
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-06 角色关系图：头部每个按钮、布局面板、详情面板全按钮、连线弹窗、菜单、空态、源码面
// ─────────────────────────────────────────────────────────────────────────────
test('EA-06: 角色关系图全按钮走查（缩放/游标/搜索/布局/面板/连线/菜单/空态/源码面）', async () => {
  await openFromData(REL_REL, '设计')
  await collapseVersionDrawer()
  const editor = page.locator('.cgraph-editor')
  await expect(editor).toBeVisible()
  await expect.poll(() => page.locator('.vue-flow__node').count(), { timeout: 10_000 }).toBe(3)

  // 1) 缩放四按钮（Vue Flow zoomTo 是 120ms 过渡：读数采样等稳定）
  const initialZoom = await settledZoom('.cgraph-zoom-level', '.vue-flow__viewport')
  await page.locator('.cgraph-chip[aria-label="放大"]').click()
  expect(await settledZoom('.cgraph-zoom-level', '.vue-flow__viewport')).not.toBe(initialZoom)
  await page.locator('.cgraph-chip[aria-label="实际大小"]').click()
  expect(await settledZoom('.cgraph-zoom-level', '.vue-flow__viewport')).toBe('100%')
  await page.locator('.cgraph-chip[aria-label="缩小"]').click()
  expect(await settledZoom('.cgraph-zoom-level', '.vue-flow__viewport')).not.toBe('100%')
  await page.locator('.cgraph-chip[aria-label="适应画布"]').click()
  expect(await settledZoom('.cgraph-zoom-level', '.vue-flow__viewport')).toMatch(/^\d+%$/)

  // 2) 章号游标：◀/▶ 步进与「最新」；输入框直接改章
  const cursorInput = page.locator('.cgraph-cursor-input')
  await expect(cursorInput).toHaveValue('40')
  await page.locator('.cgraph-chip[aria-label="上一章"]').click()
  await expect(cursorInput).toHaveValue('39')
  await page.locator('.cgraph-chip[aria-label="下一章"]').click()
  await expect(cursorInput).toHaveValue('40')
  await cursorInput.fill('1')
  await cursorInput.press('Enter')
  await page.locator('.cgraph-chip').filter({ hasText: '最新' }).click()
  await expect(cursorInput).toHaveValue('40')

  // 3) 搜索：命中计数、Enter 居中、Esc 清空
  const search = page.locator('.cgraph-search')
  await search.fill('陈默')
  await expect(page.locator('.cgraph-search-hint')).toContainText('1 / 3')
  await search.press('Enter')
  await search.press('Escape')
  await expect(search).toHaveValue('')

  // 4) 未登记卡入口：登记未登记卡（批量）→ 按钮消失，卡片落盘含 front matter
  await expect(page.getByRole('button', { name: /登记未登记卡/ })).toBeVisible()
  await page.getByRole('button', { name: /登记未登记卡/ }).click()
  await expect(page.getByRole('button', { name: /登记未登记卡/ })).toHaveCount(0, { timeout: 10_000 })
  await expect.poll(async () => readFile(join(cwd, `${CARD_DIR}/路人.md`), 'utf-8'), { timeout: 10_000 }).toContain('---')

  // 5) 布局面板三按钮：逐个可点（写回已登记卡 layout）
  await page.locator('.cgraph-layout-trigger').click()
  const layoutPanel = page.locator('.cgraph-layout-panel')
  await expect(layoutPanel).toBeVisible()
  for (const label of ['环形布局', '网格布局', '力导向布局（按关系聚拢）']) {
    await expect(layoutPanel.getByRole('button', { name: label })).toHaveCount(1)
  }
  // 环形布局必须真实改写坐标（此前 layout 为夹具预置值，全等即未执行）
  const layoutBefore = await readFile(join(cwd, `${CARD_DIR}/陈默.md`), 'utf-8')
  await layoutPanel.getByRole('button', { name: '环形布局' }).click()
  await expect(layoutPanel).toHaveCount(0)
  await expect.poll(async () => readFile(join(cwd, `${CARD_DIR}/陈默.md`), 'utf-8'), { timeout: 10_000 }).not.toBe(layoutBefore)
  await expect.poll(async () => readFile(join(cwd, `${CARD_DIR}/陈默.md`), 'utf-8'), { timeout: 10_000 }).toContain('layout: { x:')

  // 6) 详情面板：点节点 → 全字段编辑即保存 + 底部两按钮 + 关闭
  const cardNode = (name: string) => page.locator('.vue-flow__node').filter({ hasText: name }).first()
  await cardNode('陈默').click()
  const panel = page.locator('.cgraph-panel')
  await expect(panel).toBeVisible()
  await expect(panel.locator('.cgraph-panel-title')).toHaveText('陈默')
  const roleInput = panel.locator('.cgraph-field').filter({ hasText: '定位' }).locator('input')
  // 模拟慢盘：先读出布局广播对应的旧投影，在编辑后、防抖保存前才交还渲染层。
  const pending = await session.app.evaluateHandle(({ ipcMain, BrowserWindow }, path) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers
    const key = 'character:graph-read'
    const original = handlers.get(key)!
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    const state = { ready: false, release() { handlers.set(key, original); resume() } }
    handlers.set(key, async (...args) => {
      const result = await original(...args)
      state.ready = true
      await gate
      return result
    })
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('editor:tree-changed', { changedPaths: [path] })
    }
    return state
  }, REL_REL)
  try {
    await expect.poll(() => pending.evaluate(state => state.ready), { intervals: [50] }).toBe(true)
    await roleInput.fill('主角·改')
  } finally {
    await pending.evaluate(state => state.release())
    await pending.dispose()
  }
  await expect.poll(async () => readFile(join(cwd, `${CARD_DIR}/陈默.md`), 'utf-8'), { timeout: 10_000 }).toContain('主角·改')
  // 关系段编辑：添加阶段 / 删段 / 删除关系（确认）
  const relationBlock = panel.locator('.cgraph-relation').first()
  const stageCountBefore = await relationBlock.locator('.cgraph-stage').count()
  await relationBlock.getByRole('button', { name: '添加阶段' }).click()
  await expect(relationBlock.locator('.cgraph-stage')).toHaveCount(stageCountBefore + 1, { timeout: 10_000 })
  await relationBlock.locator('.cgraph-stage').last().getByRole('button', { name: '删段' }).click()
  await expect(relationBlock.locator('.cgraph-stage')).toHaveCount(stageCountBefore, { timeout: 10_000 })
  // 打开源文件：标签切到角色卡 markdown；顺带钉住「编辑即保存」的卸载边界——
  // 先等一次防抖落盘（编辑即保存），再改动后立即切换（组件随之卸载），flush 必须把在途改动落盘
  const factionInput = panel.locator('.cgraph-field').filter({ hasText: '阵营' }).locator('input')
  await factionInput.fill('快照校验阵营')
  await expect.poll(async () => readFile(join(cwd, `${CARD_DIR}/陈默.md`), 'utf-8'), { timeout: 10_000 }).toContain('快照校验阵营')
  await factionInput.fill('切走前未落盘')
  // 立刻切走（不等面板状态）：面板「编辑即保存」，「未保存 → 保存中 → 已保存」是**过渡态**，
  // 满载机器上防抖可能已经收口——断言过渡态会假红。耐久事实由下面的落盘断言兜底：
  // 值最终一定在磁盘上（要么防抖落盘，要么卸载时 flush 在途改动）。
  await panel.getByRole('button', { name: '打开源文件' }).click()
  await expect(page.locator('.file-tab.active')).toContainText('陈默.md', { timeout: 10_000 })
  await expect.poll(async () => readFile(join(cwd, `${CARD_DIR}/陈默.md`), 'utf-8'), { timeout: 20_000 }).toContain('切走前未落盘')
  await openFromData(REL_REL, '设计')
  await cardNode('白鹭').click()
  await page.locator('.cgraph-panel').getByRole('button', { name: '对 AI 下指令' }).click()
  await expect(page.locator('.workspace-panel .chat-input textarea')).toHaveValue(/修改角色「白鹭」/)
  // 预填校验后收起 AI 面板：画布被右栏挤压时靠右节点会落在面板手柄之下，拖拽连线无法命中
  await closeAiPanel()
  await page.locator('.cgraph-panel').getByRole('button', { name: '关闭' }).click()
  await expect(page.locator('.cgraph-panel')).toHaveCount(0)

  // 7) 连线弹窗：拖点建关系 → 取消不落盘
  const beforeGraph = await readFile(join(cwd, `${CARD_DIR}/陈默.md`), 'utf-8')
  const fromNode = page.locator('.vue-flow__node').filter({ hasText: '白鹭' }).first()
  const toNode = page.locator('.vue-flow__node').filter({ hasText: '陈默' }).first()
  await fromNode.hover()
  const handleBox = await fromNode.locator('.vue-flow__handle.source').boundingBox()
  await toNode.hover()
  const targetHandleBox = await toNode.locator('.vue-flow__handle.target').boundingBox()
  expect(handleBox).not.toBeNull()
  expect(targetHandleBox).not.toBeNull()
  await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(handleBox!.x + handleBox!.width / 2 + 6, handleBox!.y + handleBox!.height / 2 + 6, { steps: 2 })
  await page.mouse.move(targetHandleBox!.x + targetHandleBox!.width / 2, targetHandleBox!.y + targetHandleBox!.height / 2, { steps: 10 })
  await page.mouse.up()
  const connectModal = page.locator('.cgraph-modal')
  await expect(connectModal).toBeVisible()
  await expect(connectModal).toContainText('白鹭 → 陈默')
  await expect(connectModal.locator('.cgraph-connect-type')).toBeVisible()
  await expect(connectModal.locator('.cgraph-connect-since')).toBeVisible()
  await expect(connectModal.locator('.cgraph-connect-note')).toBeVisible()
  await connectModal.getByRole('button', { name: '取消' }).click()
  await expect(connectModal).toHaveCount(0)
  await page.waitForTimeout(400)
  expect(await readFile(join(cwd, `${CARD_DIR}/陈默.md`), 'utf-8')).toBe(beforeGraph)

  // 8) 节点右键菜单 / 空白右键菜单全项
  await cardNode('陈默').click({ button: 'right' })
  const nodeMenu = page.locator('.cgraph-menu')
  await expect(nodeMenu).toBeVisible()
  for (const label of ['打开源文件', '居中显示', '登记此卡', '对 AI 下指令']) {
    await expect(nodeMenu.getByRole('menuitem', { name: label })).toHaveCount(1)
  }
  await nodeMenu.getByRole('menuitem', { name: '居中显示' }).click()
  await page.locator('.vue-flow__pane').click({ position: { x: 20, y: 20 }, button: 'right' })
  await expect(nodeMenu).toBeVisible()
  for (const label of ['适应画布', '环形布局', '网格布局', '力导向布局']) {
    await expect(nodeMenu.getByRole('menuitem', { name: label })).toHaveCount(1)
  }
  await nodeMenu.getByRole('menuitem', { name: '适应画布' }).click()
  await expect(nodeMenu).toHaveCount(0)

  // 9) 保存按钮（保存取景与在编面板）：点击后无错误提示且图文件仍在
  await page.locator('.cgraph-header').getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.locator('.cgraph-error')).toHaveCount(0)
  await expect.poll(async () => existsSync(join(cwd, REL_REL)), { timeout: 5_000 }).toBe(true)

  await shot('ea-06-cgraph-light')

  // 10) 源码面三键
  await page.locator('.cgraph-mode-switch').getByRole('button', { name: '源码' }).click()
  await expect(page.locator('.json-source-pane')).toBeVisible()
  const sourceFoot = page.locator('.json-source-foot')
  await sourceFoot.getByRole('button', { name: '放弃草稿' }).click()
  await sourceFoot.getByRole('button', { name: '应用并返回画布' }).click()
  await expect(page.locator('.cgraph-flow')).toBeVisible()

  // 11) 空态：无角色卡的目录图
  await openFromData(EMPTY_REL, '设计')
  await expect(page.locator('.cgraph-empty')).toBeVisible()
  await expect(page.locator('.cgraph-empty')).toContainText('此目录暂无角色卡')
  await shot('ea-06-cgraph-empty')
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-07 暗色主题：四编辑面配色 token 断言 + 截图取证
// ─────────────────────────────────────────────────────────────────────────────
test('EA-07: 暗色主题下四编辑面配色与截图', async () => {
  await setTheme(page, 'dark')
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('dark')
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ink-bg').trim().toLowerCase())).toBe(THEME_BG.dark)

  // 思维导图：容器底色 = --ink-canvas-sub；节点头文字 = --ink-text；头栏 = --ink-panel
  await openFromData(MIND_REL)
  await expect(page.locator('.mindmap-editor')).toBeVisible()
  await expect.poll(() => page.locator('.markmap-node').count(), { timeout: 10_000 }).toBeGreaterThan(0)
  expect(await computedColor(page.locator('.mindmap-editor'), 'background-color')).toBe(await tokenColor('--ink-canvas-sub'))
  expect(await computedColor(page.locator('.mindmap-header'), 'background-color')).toBe(await tokenColor('--ink-panel'))
  expect(await computedColor(page.locator('.mindmap-canvas span.ink-mm-title').first(), 'color')).toBe(await tokenColor('--ink-text', 'color'))
  await shot('ea-07-mindmap-dark')

  // 时间轴：底板与刻度行底色、条目文字
  await openFromData(TL_REL)
  await expect(page.locator('.tl-canvas')).toBeVisible()
  expect(await computedColor(page.locator('.timeline-editor'), 'background-color')).toBe(await tokenColor('--ink-canvas-sub'))
  expect(await computedColor(page.locator('.timeline-header'), 'background-color')).toBe(await tokenColor('--ink-panel'))
  expect(await computedColor(page.locator('.tl-ruler'), 'background-color')).toBe(await tokenColor('--ink-panel'))
  await shot('ea-07-timeline-dark')

  // 角色关系图：画布底板、卡片底色、边标签底色（Vue Flow 主题包白底覆盖回归钉）
  await openFromData(REL_REL, '设计')
  await expect(page.locator('.cgraph-flow')).toBeVisible()
  await expect.poll(() => page.locator('.vue-flow__node').count(), { timeout: 10_000 }).toBeGreaterThan(0)
  expect(await computedColor(page.locator('.cgraph-editor'), 'background-color')).toBe(await tokenColor('--ink-canvas-sub'))
  // 角色卡底色契约（原意：底色必须取本仓令牌，绝不回落 Vue Flow 默认白底）：
  // 未着色卡（无阵营/定位）底色 = --ink-panel；着色卡 = 该卡自己的阵营浅底 --cgraph-hue-soft（颜色即数据）。
  // 两种形态都必须是本仓令牌解析值，且暗色下都不得是白底。
  const firstCard = page.locator('.cgraph-card').first()
  const cardBg = await computedColor(firstCard, 'background-color')
  expect(cardBg, '角色卡底色不得为 Vue Flow 默认白底').not.toBe('rgb(255, 255, 255)')
  const cardTone = await firstCard.evaluate(el => ({
    toned: el.classList.contains('is-toned'),
    hueSoft: getComputedStyle(el).getPropertyValue('--cgraph-hue-soft').trim(),
  }))
  if (cardTone.toned) {
    expect(cardTone.hueSoft, '着色卡必须带阵营浅底令牌 --cgraph-hue-soft').not.toBe('')
    // 用探针把该卡的令牌解析为计算色，与卡片实际底色逐值对账（证明底色确实来自这张卡的阵营色）
    const resolved = await firstCard.evaluate((el, token) => {
      const probe = document.createElement('div')
      probe.style.backgroundColor = token
      el.appendChild(probe)
      const color = getComputedStyle(probe).backgroundColor
      probe.remove()
      return color
    }, cardTone.hueSoft)
    expect(cardBg, '着色卡底色应等于自身的阵营浅底令牌').toBe(resolved)
  } else {
    expect(cardBg, '未着色卡底色应为本仓面板色').toBe(await tokenColor('--ink-panel'))
  }
  const edgeTextBg = page.locator('.vue-flow__edge-textbg').first()
  if (await edgeTextBg.count() > 0) {
    expect(await computedColor(edgeTextBg, 'fill'), '边标签底色不得为硬编码白').toBe(await tokenColor('--ink-panel'))
  }
  await shot('ea-07-cgraph-dark')

  // Markdown：编辑区与预览区在暗色下的底色/文字色
  await openFromData(MD_REL, '总纲')
  await expect(page.locator('.canvas-codemirror .cm-content')).toBeVisible()
  expect(await computedColor(page.locator('.editor-toolbar'), 'background-color')).toBe(await tokenColor('--ink-panel'))
  await shot('ea-07-markdown-dark')

  await setTheme(page, 'light')
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('light')
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-08 布局不变量：头栏高度、画布铺满、关键按钮不越界（1280x720 最小窗口）
// ─────────────────────────────────────────────────────────────────────────────
test('EA-08: 四编辑面布局不变量（头栏高度/画布铺满/按钮不越界）', async () => {
  // 思维导图
  await openFromData(MIND_REL)
  await collapseVersionDrawer()
  const mindEditor = page.locator('.mindmap-editor')
  await expectInside(page.locator('.mindmap-header'), mindEditor, '思维导图头栏')
  const mindHeaderBox = await page.locator('.mindmap-header').boundingBox()
  expect(mindHeaderBox!.height).toBeGreaterThanOrEqual(40)
  for (const selector of ['.mindmap-zoom', '.mindmap-mode-switch']) {
    await expectInside(page.locator(selector), page.locator('.mindmap-header'), `思维导图 ${selector}`)
  }
  const mindCanvas = await page.locator('.mindmap-canvas').boundingBox()
  const mindRoot = await mindEditor.boundingBox()
  expect(mindCanvas!.width).toBeGreaterThan(mindRoot!.width * 0.5)
  expect(mindCanvas!.height).toBeGreaterThan(200)

  // 时间轴
  await openFromData(TL_REL)
  const tlEditor = page.locator('.timeline-editor')
  await expectInside(page.locator('.timeline-header'), tlEditor, '时间轴头栏')
  expect((await page.locator('.timeline-header').boundingBox())!.height).toBeGreaterThanOrEqual(40)
  await expectInside(page.locator('.timeline-zoom'), page.locator('.timeline-header'), '时间轴缩放组')
  await expectInside(page.locator('.timeline-view-switch'), page.locator('.timeline-header'), '时间轴视图切换')
  const tlCanvas = await page.locator('.tl-canvas').boundingBox()
  expect(tlCanvas!.height).toBeGreaterThan(200)
  await page.locator('.tl-item').first().click()
  await expectInside(page.locator('.timeline-inspector'), tlEditor, '时间轴检查器')

  // 角色关系图
  await openFromData(REL_REL, '设计')
  const cgraphEditor = page.locator('.cgraph-editor')
  await expectInside(page.locator('.cgraph-header'), cgraphEditor, '关系图头栏')
  expect((await page.locator('.cgraph-header').boundingBox())!.height).toBeGreaterThanOrEqual(40)
  for (const selector of ['.cgraph-zoom', '.cgraph-cursor', '.cgraph-mode-switch']) {
    await expectInside(page.locator(selector), page.locator('.cgraph-header'), `关系图 ${selector}`)
  }
  const flowBox = await page.locator('.cgraph-flow').boundingBox()
  expect(flowBox!.width).toBeGreaterThan(400)
  expect(flowBox!.height).toBeGreaterThan(200)

  // Markdown 工具栏与状态栏
  await openFromData(MD_REL, '总纲')
  await expect(page.locator('.canvas-codemirror .cm-content')).toBeVisible()
  const editorCanvas = page.locator('.editor-canvas')
  await expectInside(page.locator('.editor-toolbar'), editorCanvas, 'Markdown 工具栏')
  await expectInside(page.locator('.editor-status-bar'), editorCanvas, 'Markdown 状态栏')
  await expectInside(page.locator('.editor-toolbar .toolbar-save'), page.locator('.editor-toolbar'), '保存按钮')
  await expectInside(page.locator('.editor-toolbar .view-switch'), page.locator('.editor-toolbar'), '视图切换')

  await shot('ea-08-layout-final')
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-09 思维导图/时间轴源码面非法输入阻断的落盘证明（对照面：保存按钮 disabled 态即阻断）
// ─────────────────────────────────────────────────────────────────────────────
test('EA-09: 时间轴源码面非法 JSON 阻断保存且磁盘不变', async () => {
  await openFromData(TL_REL)
  await collapseVersionDrawer()
  await page.locator('.timeline-mode-switch').getByRole('button', { name: '源码' }).click()
  const sourceEditor = page.locator('.json-source-editor .cm-content')
  await expect(sourceEditor).toBeVisible()
  const before = await readFile(join(cwd, TL_REL), 'utf-8')
  await sourceEditor.click()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('{ not json')
  await expect(page.locator('.json-source-notice')).toContainText('JSON 语法错误')
  await expect(page.locator('.json-source-foot').getByRole('button', { name: '保存' })).toBeDisabled()
  await expect(page.locator('.json-source-foot').getByRole('button', { name: '应用并返回画布' })).toBeDisabled()
  await page.waitForTimeout(800)
  expect(await readFile(join(cwd, TL_REL), 'utf-8')).toBe(before)
  await page.locator('.json-source-foot').getByRole('button', { name: '放弃草稿' }).click()
  await expect(page.locator('.json-source-notice')).toHaveCount(0)
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-10 编辑器状态提示面：保存中/未保存/已保存三态（编辑 → 磁盘一致）
// ─────────────────────────────────────────────────────────────────────────────
test('EA-10: 思维导图保存状态三态与磁盘一致性', async () => {
  await openFromData(MIND_REL)
  await collapseVersionDrawer()
  const saveState = page.locator('.mindmap-save-state')
  await expect(page.locator('.mindmap-editor')).toBeVisible()
  // 结构变更 → 未保存/保存中 → 已保存
  const nodeTitle = page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: '承' }) }).first().locator('span.ink-mm-title')
  await nodeTitle.click()
  await page.locator('.mindmap-editor').press('Tab')
  const nodeEditor = page.locator('.mindmap-node-editor')
  await expect(nodeEditor).toBeVisible()
  await nodeEditor.locator('input').fill(`状态校验-${Date.now()}`)
  await nodeEditor.getByRole('button', { name: '确定' }).click()
  await expect(saveState).toHaveText('已保存', { timeout: 10_000 })
  const disk = JSON.parse(await readFile(join(cwd, MIND_REL), 'utf-8')) as { children: Array<{ title: string; children?: Array<{ title: string }> }> }
  const cheng = disk.children.find(child => child.title === '承')
  expect(cheng?.children?.some(child => child.title.startsWith('状态校验-'))).toBe(true)
  expect(existsSync(join(novelDirOf(), MIND_REL))).toBe(true)
})

// ─────────────────────────────────────────────────────────────────────────────
// EA-11 大纲编辑器卸载边界：改动后立即切走标签，防抖窗口内的改动必须已落盘
// ─────────────────────────────────────────────────────────────────────────────
test('EA-11: 思维导图/时间轴改动后立即切走标签，在途改动已落盘', async () => {
  // 思维导图：改名后不等防抖，直接切到另一文件（组件随标签切换卸载）
  await openFromData(MIND_REL)
  await collapseVersionDrawer()
  const stamp = Date.now()
  const nodeTitle = page.locator('g.markmap-node').filter({ has: page.locator('span.ink-mm-title', { hasText: '承' }) }).first().locator('span.ink-mm-title')
  await nodeTitle.dblclick()
  const nodeEditor = page.locator('.mindmap-node-editor')
  await expect(nodeEditor).toBeVisible()
  await nodeEditor.locator('input').fill(`卸载边界-${stamp}`)
  await nodeEditor.getByRole('button', { name: '确定' }).click()
  // 立即切走（不等待防抖）
  await openFromData(TXT_REL, '正文')
  await expect.poll(async () => readFile(join(cwd, MIND_REL), 'utf-8'), { timeout: 10_000 }).toContain(`卸载边界-${stamp}`)

  // 时间轴：新增事件后不等防抖，直接切走
  await openFromData(TL_REL)
  await collapseVersionDrawer()
  const beforeCount = (JSON.parse(await readFile(join(cwd, TL_REL), 'utf-8')) as { items: unknown[] }).items.length
  await page.getByRole('button', { name: '＋ 事件' }).click()
  await openFromData(TXT_REL, '正文')
  await expect.poll(async () => (JSON.parse(await readFile(join(cwd, TL_REL), 'utf-8')) as { items: unknown[] }).items.length, { timeout: 10_000 }).toBe(beforeCount + 1)
})
