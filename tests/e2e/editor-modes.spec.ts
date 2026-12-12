/**
 * Markdown 编辑器三模式 e2e（docs/markdown-editor-modes-design.md §3/§4/§5/§6/§10）：
 * - 编辑 / 分屏 / 预览三段切换与容器存在性；
 * - 编辑器预览不渲染 mermaid（围栏按源码显示，无 svg）；
 * - 工具栏基础语法：插入表格骨架、块级引用前缀、快捷键、窄容器「更多」下拉；
 * - 分屏行锚双向同步滚动，以及 1280 窗口下的宽度退化（停活跃侧）与恢复；
 * - 编辑态纯文本契约（不改动既有 MODE 断言，另立用例）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, setViewport, VISUAL_VIEWPORT, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir, reopenWorkspace } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = '编辑器三模式验证'
const MD_REL = '资料库/三模式.md'
const LONG_REL = '资料库/长文.md'
const NARROW_REL = '资料库/窄容器.md'
const WIDE_REL = '资料库/宽表.md'
const WIDE_HEADER = ['技能名', '类别', '距离', '伤害类型', '伤害', '回复', '护盾', '减伤', '双抗', '控制', '位移', '成长项', '核心效果']
const WIDE_CONTENT = [
  '# 宽表',
  '',
  `| ${WIDE_HEADER.join(' | ')} |`,
  `| ${WIDE_HEADER.map(() => '---').join(' | ')} |`,
  ...Array.from({ length: 4 }, (_v, i) => `| ${[
    `技能${i + 1}`, '伤害类', '超远', '物理', '高', '无', '无', '无', '无', '无', '无', '伤害随攻击力',
    '原地架枪蓄力，数秒后射出一发超远子弹；距离越远伤害越高，近距离反而刮痧；蓄力期间不能移动，一移动就取消，前摇长，对面一个闪避就空了。',
  ].join(' | ')} |`),
  '',
].join('\n')
const MD_CONTENT = [
  '# 标题',
  '',
  '段落一',
  '',
  '- 列表项',
  '',
  '```mermaid',
  'flowchart LR',
  '  A --> B',
  '```',
  '',
].join('\n')
const LONG_CONTENT = [
  '# 长文标题',
  ...Array.from({ length: 20 }, (_v, i) => `段落 ${i + 1}：${'文字'.repeat(20)}`),
  '## 第二节',
  ...Array.from({ length: 20 }, (_v, i) => `第二节段落 ${i + 1}：${'文字'.repeat(20)}`),
  '## 第三节',
  ...Array.from({ length: 20 }, (_v, i) => `第三节段落 ${i + 1}：${'文字'.repeat(20)}`),
  '',
].join('\n')

let session: ElectronSession
let page: Page
let cwd = ''

test.beforeAll(async () => {
  session = await launchElectronSession('editor-modes')
  await createNovelViaUI(session.page, NOVEL)
  cwd = novelDir(session, NOVEL)
  await mkdir(join(cwd, '资料库'), { recursive: true })
  await writeFile(join(cwd, MD_REL), MD_CONTENT, 'utf-8')
  await writeFile(join(cwd, LONG_REL), LONG_CONTENT, 'utf-8')
  // EM-09 专用文件：窄容器形态用例独立于前序用例对共享文件的改写，避免选区/保存竞态
  await writeFile(join(cwd, NARROW_REL), '# 窄容器标题\n\n正文段落\n', 'utf-8')
  // EM-13 宽表：列多 + 末列长文本，窄预览下不得把列压到最小宽再折行
  await writeFile(join(cwd, WIDE_REL), WIDE_CONTENT, 'utf-8')

  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL }).getByRole('button', { name: '打开' }).click()
  page = await opening
  await expect(page.locator('.workspace-shell')).toBeVisible()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

async function ensureWorkspace(): Promise<Page> {
  const existing = session.app.windows().find(win => !win.isClosed() && win.url().includes('/novel/'))
  if (existing) return existing
  // 工作台窗口已不存在（被关闭/崩溃）：经列表窗重开（helper 校验 .workspace-shell 已挂载）
  return reopenWorkspace(session.app, session.page, NOVEL)
}

async function openFile(relPath: string, activeName: string): Promise<void> {
  page = await ensureWorkspace()
  await expect(page.locator('.workspace-shell')).toBeVisible()
  await page.locator('.section-btn').filter({ hasText: '资料' }).click()
  const node = page.locator(`.file-tree-node[data-tree-path="${relPath}"]`)
  if (!(await node.isVisible().catch(() => false))) {
    await page.locator('.file-tree-node[data-tree-path="资料库"]').click()
  }
  await node.click()
  await expect(page.locator('.file-tab.active')).toContainText(activeName)
  // 模式为跨标签记忆的全局值：用例起始统一回到编辑态，避免受前序用例的预览态影响
  const editButton = page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '编辑' })
  if (await editButton.isVisible().catch(() => false)) await editButton.click()
}

function openMd(): Promise<void> {
  return openFile(MD_REL, '三模式.md')
}

test('EM-01: 三模式切换（编辑 / 分屏 / 预览）', async () => {
  await openMd()
  const viewSwitch = page.locator('.editor-toolbar-right .view-switch')
  await expect(viewSwitch).toBeVisible()
  await expect(viewSwitch.getByRole('button')).toHaveCount(3)

  // 分屏：中缝与两侧编辑/预览同时可见
  await viewSwitch.getByRole('button', { name: '分屏' }).click()
  await expect(page.locator('.canvas-divider')).toBeVisible()
  await expect(page.locator('.canvas-codemirror .cm-editor')).toBeVisible()
  await expect(page.locator('.markdown-preview')).toBeVisible()

  // 编辑：中缝消失，预览让位
  await viewSwitch.getByRole('button', { name: '编辑' }).click()
  await expect(page.locator('.canvas-divider')).toHaveCount(0)
  await expect(page.locator('.canvas-codemirror .cm-editor')).toBeVisible()

  // 预览：编辑面隐藏（v-show display:none），预览可见
  await viewSwitch.getByRole('button', { name: '预览' }).click()
  await expect(page.locator('.markdown-preview')).toBeVisible()
  await expect(page.locator('.canvas-codemirror .cm-editor')).toBeHidden()
})

test('EM-02: 编辑器预览不渲染 mermaid（围栏按源码显示，无 svg）', async () => {
  await openMd()
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '预览' }).click()
  const preview = page.locator('.markdown-preview')
  await expect(preview).toBeVisible()
  await expect(preview).toContainText('flowchart LR')
  await expect(preview.locator('svg')).toHaveCount(0)
})

/** 点某个基础语法动作：宽容器直接点按钮；窄容器（≤1000px，块级/插入组折叠）经「更多」下拉点同名项 */
async function clickFormat(label: string): Promise<void> {
  const chip = page.locator(`.editor-toolbar button[aria-label="${label}"]`)
  if (await chip.isVisible().catch(() => false)) {
    await chip.click()
    return
  }
  await page.locator('.editor-toolbar button[aria-label="更多格式"]').click()
  await page.locator('.n-dropdown-option').filter({ hasText: label }).first().click()
}

test('EM-03: 工具栏插入表格（可视化选择行列）', async () => {
  await openMd()
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '编辑' }).click()
  const content = page.locator('.canvas-codemirror .cm-content')
  await content.click()
  await page.keyboard.press('Control+End')
  await clickFormat('表格')
  // 可视化网格选择 3 行 × 3 列
  await page.getByRole('button', { name: '3 行 3 列' }).click()
  await expect(content).toContainText('| --- | --- | --- |')
})

test('EM-04: 工具栏引用前缀（块级语法）', async () => {
  await openMd()
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '编辑' }).click()
  const content = page.locator('.canvas-codemirror .cm-content')
  await content.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('引用我')
  await clickFormat('引用')
  await expect(content).toContainText('> 引用我')
  // 落盘由防抖自动保存完成：轮询磁盘确认引用前缀已写入
  await expect.poll(async () => readFile(join(cwd, MD_REL), 'utf-8'), { timeout: 10_000 }).toContain('> 引用我')
})

test('EM-05: 分屏下点击右侧大纲条目带动预览同步滚动', async () => {
  await openFile(LONG_REL, '长文.md')
  const viewSwitch = page.locator('.editor-toolbar-right .view-switch')
  await viewSwitch.getByRole('button', { name: '分屏' }).click()
  await expect(page.locator('.canvas-divider')).toBeVisible()

  const preview = page.locator('.markdown-preview')
  await expect(preview).toBeVisible()
  // 点击 § 指示器展开大纲面板，点最后一个标题（文末小节）
  await page.locator('.outline-indicator').click()
  const items = page.locator('.outline-item')
  await expect(items.first()).toBeVisible()
  await items.last().click()
  // 编辑侧聚焦后预览应已滚到对应小节（scrollTop > 0）
  await expect.poll(() => preview.evaluate(el => el.scrollTop), { timeout: 10_000 }).toBeGreaterThan(0)
})

test('EM-06: 工具栏链接与图片骨架', async () => {
  await openMd()
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '编辑' }).click()
  const content = page.locator('.canvas-codemirror .cm-content')
  await content.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  // 链接：空选区插入 []() 骨架、光标落 [] 内，直接输入即成链接文字
  await clickFormat('链接')
  await page.keyboard.type('墨灵')
  await expect(content).toContainText('[墨灵]()')
  // 图片：插入 ![]() 骨架
  await page.keyboard.press('Control+End')
  await clickFormat('图片')
  await expect(content).toContainText('![]()')
  await expect.poll(async () => readFile(join(cwd, MD_REL), 'utf-8'), { timeout: 10_000 }).toContain('![]()')
})

test('EM-07: 工具栏快捷键提示与实际键位一致（加粗/斜体/下划线/删除线/链接）', async () => {
  await openMd()
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '编辑' }).click()
  const content = page.locator('.canvas-codemirror .cm-content')
  await content.click()
  // 每个按钮 title 公布的快捷键即实际生效的键位：逐个按下并断言落盘产物（展示与功能一致）。
  // 断言以磁盘为准：CM6 视口虚拟化下 DOM 文本只是渲染窗口，不能代表全文。
  const cases = [
    { label: '加粗', hint: 'Ctrl+B', key: 'Control+b', typed: '加粗字', result: '**加粗字**' },
    { label: '斜体', hint: 'Ctrl+I', key: 'Control+i', typed: '斜体字', result: '*斜体字*' },
    { label: '下划线', hint: 'Ctrl+U', key: 'Control+u', typed: '下划线字', result: '<u>下划线字</u>' },
    { label: '删除线', hint: 'Ctrl+Shift+X', key: 'Control+Shift+x', typed: '删除字', result: '~~删除字~~' },
    { label: '链接', hint: 'Ctrl+K', key: 'Control+k', typed: '', result: '[]()' },
  ]
  for (const item of cases) {
    // 每轮先点回编辑面再定位文末：上一轮快捷键/输入后焦点漂移会让后续按键落空
    await content.click()
    await page.keyboard.press('Control+End')
    await page.keyboard.press('Enter')
    // 按钮 title 公布的快捷键须与实际键位一致
    await expect(page.locator(`.editor-toolbar button[aria-label="${item.label}"]`)).toHaveAttribute('title', new RegExp(item.hint.replace(/\+/g, '\\+')))
    await page.keyboard.press(item.key)
    if (item.typed) await page.keyboard.type(item.typed)
    // 空选区插入标记对、光标居中；直接输入即成对应格式（无输入项时即为骨架本身）
    await expect.poll(async () => readFile(join(cwd, MD_REL), 'utf-8'), { timeout: 10_000 }).toContain(item.result)
  }
})

test('EM-08: 分屏首进折叠右侧对话面板、退出恢复', async () => {
  await openMd()
  const panel = page.locator('.workspace-panel')
  const panelBtn = page.getByTestId('ai-assistant-btn')
  // 先确保右栏展开
  if (!(await panel.evaluate(el => el.classList.contains('open')).catch(() => false))) await panelBtn.click()
  await expect(panel).toHaveClass(/open/)
  // 进入分屏：右栏自动收拢给编辑区让位
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '分屏' }).click()
  await expect(page.locator('.canvas-divider')).toBeVisible()
  await expect(panel).not.toHaveClass(/open/)
  // 退出分屏：恢复进分屏前的展开态
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '编辑' }).click()
  await expect(panel).toHaveClass(/open/)
})

/** 右栏展开态归一：真源为 .workspace-panel 的 open 类（≠ 目标态才点 toggle，避免多余点击扰动） */
async function setPanel(open: boolean): Promise<void> {
  const panel = page.locator('.workspace-panel')
  const isOpen = await panel.evaluate(el => el.classList.contains('open'))
  if (isOpen === open) return
  await page.getByTestId('ai-assistant-btn').click()
  if (open) await expect(panel).toHaveClass(/open/)
  else await expect(panel).not.toHaveClass(/open/)
}

// ── P2 窄容器形态：块级/插入组折叠进「更多」下拉（@container editor-toolbar ≤1000px）──
test('EM-09: 窄容器工具栏折叠为「更多」下拉（块级/插入组收起）', async () => {
  await setViewport(session.app, page, VISUAL_VIEWPORT)
  await openFile(NARROW_REL, '窄容器.md')
  // 展开右栏把中栏压到工具栏折叠断点（@container editor-toolbar ≤1000px）以下
  await setPanel(true)
  const more = page.locator('.editor-toolbar .toolbar-more')
  await expect(more).toBeVisible()
  await expect(page.locator('.editor-toolbar .editor-toolbar-collapsible').first()).toBeHidden()
  // 经「更多」下拉插入引用前缀，验证折叠分支真实可用（非仅样式收起）
  const content = page.locator('.canvas-codemirror .cm-content')
  await content.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('折叠引用')
  await more.click()
  await page.locator('.n-dropdown-option').filter({ hasText: '引用' }).first().click()
  await expect(content).toContainText('> 折叠引用')
})

// ── 宽度行为（设计 §10 P0 出口 / §11 风险 6）：1280 最小窗口下的分屏退化与恢复 ──
// 分屏阈值 = minEditor(400) + minPreview(220) + divider(4) = 624px，进退迟滞 24px。
// 窗口 minWidth 1280：右栏收拢后中栏 ~1015px（可分屏）；手动展开右栏（默认 480px）后
// 中栏 ~530px < 阈值 → 分屏静默退化为活跃侧单栏，收起右栏即恢复。
test('EM-10: 分屏宽度退化单栏（停活跃侧）与恢复分屏', async () => {
  await setViewport(session.app, page, VISUAL_VIEWPORT)
  await openMd()
  await setPanel(true)
  // 进入分屏：右栏自动收拢，编辑侧实测 ≥ 400px（分屏源码编辑底线）
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '分屏' }).click()
  await expect(page.locator('.canvas-divider')).toBeVisible()
  const editorWidth = await page.locator('.canvas-panes .writing-stage').evaluate(el => el.getBoundingClientRect().width)
  expect(editorWidth).toBeGreaterThanOrEqual(400)
  // 用户手势落在预览侧 → 活跃侧 = preview（退化后应停留此侧）
  await page.locator('.markdown-preview').dispatchEvent('wheel')
  // 手动展开右栏 → 中栏不足阈值 → 分屏退化单栏，停在活跃的预览侧（不弹回编辑侧）
  await setPanel(true)
  await expect(page.locator('.canvas-divider')).toHaveCount(0)
  await expect(page.locator('.markdown-preview')).toBeVisible()
  await expect(page.locator('.canvas-codemirror .cm-editor')).toBeHidden()
  await expect(page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '预览' })).toHaveClass(/active/)
  // 收起右栏 → 宽度恢复 → 重回分屏
  await setPanel(false)
  await expect(page.locator('.canvas-divider')).toBeVisible()
})

// ── 分屏行锚双向同步滚动（设计 §4）：编辑↔预览两侧用户滚动互驱（80ms 防回环守卫）──
test('EM-11: 分屏双向同步滚动（编辑→预览、预览→编辑）', async () => {
  await setViewport(session.app, page, VISUAL_VIEWPORT)
  await openFile(LONG_REL, '长文.md')
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '分屏' }).click()
  await expect(page.locator('.canvas-divider')).toBeVisible()
  const preview = page.locator('.markdown-preview')
  const scroller = page.locator('.canvas-codemirror .cm-scroller')
  await expect(preview).toBeVisible()

  // 编辑 → 预览：用户在编辑侧滚动（wheel 置活跃侧），预览被带动滚到对应块
  await page.locator('.canvas-panes .writing-stage').dispatchEvent('wheel')
  const scrollHeight = await scroller.evaluate(el => el.scrollHeight)
  await scroller.evaluate((el, h) => { el.scrollTop = h }, scrollHeight)
  await expect.poll(() => preview.evaluate(el => el.scrollTop), { timeout: 10_000 }).toBeGreaterThan(0)

  // 等过程化滚动守卫（80ms）释放，避免预览侧改写被守卫吞掉
  await page.waitForTimeout(200)

  // 预览 → 编辑：用户在预览侧滚动（wheel 置活跃侧），滚回顶部带动编辑区回顶
  await preview.dispatchEvent('wheel')
  await preview.evaluate(el => { el.scrollTop = 0 })
  await expect.poll(() => scroller.evaluate(el => el.scrollTop), { timeout: 10_000 }).toBeLessThanOrEqual(2)
})

// ── 中缝拖拽只在本轮按住期间生效：松开即结束 ──
// 旧缺陷：入口用 pointerdown 并在处理器里 preventDefault，按 Pointer Events 兼容映射会压掉本次
// 手势的 mouseup，beginPointerSession 的 mouse 监听永远收不到收尾 → 中缝跟随无按键的鼠标继续走。
test('EM-12: 分屏中缝按住才拖动，松开立即结束', async () => {
  await setViewport(session.app, page, VISUAL_VIEWPORT)
  await openMd()
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '分屏' }).click()
  const divider = page.locator('.canvas-divider')
  await expect(divider).toBeVisible()
  // 等进入分屏时的右栏自动收拢与布局稳定，避免拖拽途中容器宽度变化干扰读数
  await expect(page.locator('.workspace-panel')).not.toHaveClass(/open/)
  await page.waitForTimeout(300)

  const stageWidth = (): Promise<number> =>
    page.locator('.canvas-panes .writing-stage').evaluate(el => el.getBoundingClientRect().width)
  const before = await stageWidth()
  const box = (await divider.boundingBox())!
  const startX = box.x + box.width / 2
  const y = box.y + box.height / 2

  // 按住 → 拖动：中缝实时跟随
  await page.mouse.move(startX, y)
  await page.mouse.down()
  await page.mouse.move(startX + 80, y, { steps: 5 })
  await expect.poll(stageWidth).toBeGreaterThan(before + 40)
  await page.mouse.up()
  await expect(divider).not.toHaveClass(/dragging/)
  const settled = await stageWidth()

  // 松开后无按键移动鼠标：分屏比例不得继续变化
  await page.mouse.move(startX + 220, y, { steps: 5 })
  await page.waitForTimeout(150)
  expect(Math.abs((await stageWidth()) - settled)).toBeLessThanOrEqual(1)

  // 对半复位，避免影响后续用例的可用宽度
  await divider.focus()
  await page.keyboard.press('Home')
})

// ── 宽表：按内容自然宽度铺开、容器横向滚动，单元格不折行 ──
// 旧样式 table { width:100% } 把多列压到每列 min-width 6em，末列长文折成十余行 → 左侧看起来
// 「行高特别高、却没有内容」；现在宽表整体横向滚动，行高回到单行。
test('EM-13: 预览宽表按内容宽度横向滚动，单元格不折行', async () => {
  await setViewport(session.app, page, VISUAL_VIEWPORT)
  await openFile(WIDE_REL, '宽表.md')
  await page.locator('.editor-toolbar-right .view-switch').getByRole('button', { name: '预览' }).click()
  const wrap = page.locator('.markdown-preview .md-table-wrap')
  await expect(wrap).toBeVisible()
  await expect(wrap.locator('tbody tr')).toHaveCount(4)

  const metrics = await wrap.evaluate(el => {
    const table = el.querySelector('table') as HTMLTableElement
    const row = table.querySelector('tbody tr') as HTMLTableRowElement
    const cellStyle = getComputedStyle(row.cells[0])
    const lineHeight = Number.parseFloat(cellStyle.lineHeight) || Number.parseFloat(cellStyle.fontSize) * 1.85
    return {
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
      rowHeight: row.getBoundingClientRect().height,
      lineHeight,
    }
  })
  // 13 列 + 末列长文：表格超出预览宽度，横向滚动承接
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth)
  // 行高由单行文字 + 上下内边距决定（旧实现在窄预览下可达行高的十倍以上）
  expect(metrics.rowHeight).toBeLessThan(metrics.lineHeight * 3)
  // 表格内左右滚动真实可用
  const scrolledLeft = await wrap.evaluate(el => {
    el.scrollLeft = 120
    return el.scrollLeft
  })
  expect(scrolledLeft).toBeGreaterThan(0)
})
