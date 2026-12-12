/**
 * 专项 E2E：编辑器文档大纲浮窗（DocumentOutline）。
 *
 * 覆盖：
 *   DO-01 折叠态指示器渲染并展示标题总数。
 *   DO-02 点击指示器展开大纲面板：标题/计数/层级圆点与缩进按文档顺序呈现。
 *   DO-03 点击远端标题项，编辑器滚动使该标题行进入可视区。
 *   DO-04 滚回文首后，视口首行对应的标题项高亮（is-active）。
 *   DO-05 关闭按钮把面板折叠回指示器。
 *
 * 文档准备：创建小说后、打开工作台前把长文档覆写到 总纲/00-总纲.md 落盘
 * （点击文件树打开标签页时从磁盘加载）：避免向 CodeMirror 注入近五百行
 * 引发的布局/存储同步竞态，大纲（EditorLayout outlineHeadings）打开即可用。
 * 大纲挂载条件（EditorLayout v-if）：activeTab && outlineHeadings.length > 0，
 * 编辑/预览模式共用 canvas-surface 的 surface-overlay 插槽，无额外模式限制。
 */
import { test, expect, type Page } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir } from './helpers/workspace'

test.setTimeout(180_000)

let session: ElectronSession
let workspace: Page

const novelName = '大纲导航小说'

// 每节 = 1 行标题 + 120 行补白：4 节共 484 行；末节标题落在第 363 行，
// 远超 1440p 视口一屏可容纳的行数，保证「点击远端标题必然产生大幅滚动」
const FILLER_PER_SECTION = 120

const HEADINGS = [
  { level: 1, text: '星海纪元 · 世界根基' },
  { level: 2, text: '主线脉络与三幕推进' },
  { level: 3, text: '暗线伏笔与回收清单' },
  { level: 2, text: '终局收束与余韵' },
]

/** 按 HEADINGS 拼装长文档：标题行号由布局推导（i × 节高），与断言共用同一来源 */
function buildOutlineDocument(): string {
  const lines: string[] = []
  HEADINGS.forEach((heading, section) => {
    lines.push(`${'#'.repeat(heading.level)} ${heading.text}`)
    for (let i = 0; i < FILLER_PER_SECTION; i++) {
      // 补白行不得以 # 开头，避免污染 outlineHeadings 的标题计数
      lines.push(`第 ${section + 1} 节补白 ${i}：星门航路与旧地球文明的残响记录。`)
    }
  })
  return lines.join('\n')
}

/** 幂等展开大纲面板：鼠标移出面板 2 秒后自动折叠（DocumentOutline onLeave 定时器），每个用例前收敛到展开态 */
async function ensurePanelExpanded() {
  if (await workspace.locator('.outline-indicator').isVisible().catch(() => false)) {
    await workspace.locator('.outline-indicator').click()
  }
  await expect(workspace.locator('.outline-panel')).toBeVisible({ timeout: 5_000 })
}

/** .cm-scroller（CodeMirror 实际滚动容器）当前 scrollTop；缺失时返回 -1 让轮询断言显式失败 */
function readScrollTop(): Promise<number> {
  return workspace.evaluate(() => document.querySelector<HTMLElement>('.cm-scroller')?.scrollTop ?? -1)
}

/** 按标题文本定位大纲项（标题文本在文档内唯一） */
function outlineItem(text: string) {
  return workspace.locator('.outline-item').filter({ hasText: text })
}

test.beforeAll(async () => {
  session = await launchElectronSession('document-outline')
  await createNovelViaUI(session.page, novelName)
  // 脚手架落盘后覆写长文档（必须在打开工作台前：标签页打开时才从磁盘读取内容）
  const outlinePath = join(novelDir(session, novelName), '总纲', '00-总纲.md')
  await writeFile(outlinePath, buildOutlineDocument(), 'utf-8')

  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })

  // 目录树默认折叠：先点「总纲」分区按钮展开，再点击 00-总纲.md 打开标签页
  const sidebar = workspace.locator('.workspace-sidebar')
  await sidebar.locator('.section-btn').filter({ hasText: '总纲' }).click()
  await sidebar.locator('.file-tree-name', { hasText: '00-总纲.md' }).first().click()
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toBeVisible({ timeout: 10_000 })
  // 文档载入后大纲指示器必须出现（v-if 依赖 activeTab 与标题解析完成）
  await expect(workspace.locator('.outline-indicator')).toBeVisible({ timeout: 10_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

// 用例间强顺序耦合（面板展开态与编辑器滚动位置被后续用例消费）：serial 模式，前置失败后续跳过
test.describe('文档大纲浮窗', () => {
  test.describe.configure({ mode: 'serial' })

  test('DO-01: 折叠指示器展示文档标题总数', async () => {
    const indicator = workspace.locator('.outline-indicator')
    await expect(indicator).toBeVisible()
    await expect(indicator).toHaveAttribute('title', `大纲 (${HEADINGS.length} 个标题)`)
    await expect(indicator.locator('.indicator-count')).toHaveText(String(HEADINGS.length))
  })

  test('DO-02: 点击指示器展开大纲面板，标题文本与层级圆点按文档顺序呈现', async () => {
    await ensurePanelExpanded()
    await expect(workspace.locator('.outline-title')).toHaveText('大纲')
    await expect(workspace.locator('.outline-count')).toHaveText(String(HEADINGS.length))
    const items = workspace.locator('.outline-item')
    await expect(items).toHaveCount(HEADINGS.length)
    for (let i = 0; i < HEADINGS.length; i++) {
      const heading = HEADINGS[i]
      const item = items.nth(i)
      await expect(item.locator('.outline-text')).toHaveText(heading.text)
      // 层级圆点：# 重复次数 = 标题级别，并带对应 level-* 配色类
      const bullet = item.locator('.outline-bullet')
      await expect(bullet).toHaveText('#'.repeat(heading.level))
      await expect(bullet).toHaveClass(`outline-bullet level-${heading.level}`)
      // 层级缩进：(level-1)×14px 步长 + 12px 基数（DocumentOutline 组件内字面量，非配置项）
      await expect(item).toHaveCSS('padding-left', `${(heading.level - 1) * 14 + 12}px`)
    }
  })

  test('DO-03: 点击远端标题项，编辑器滚动使该标题行进入可视区', async () => {
    await ensurePanelExpanded()
    // 前置：新开标签页尚未滚动
    await expect.poll(readScrollTop, { timeout: 10_000 }).toBe(0)
    const lastHeading = HEADINGS[HEADINGS.length - 1]
    await outlineItem(lastHeading.text).click()
    // 目标标题在 484 行文档的第 363 行（距文首数千像素），阈值取 1000px 排除微小抖动、证明真实滚动定位
    await expect.poll(readScrollTop, { timeout: 10_000 }).toBeGreaterThan(1000)
    // 目标标题行进入滚动容器可视区（CM 按需渲染行：该行被渲染且与容器矩形相交即定位成功）
    await expect.poll(async () => workspace.evaluate((text) => {
      const scroller = document.querySelector('.cm-scroller')
      if (!scroller) return false
      const containerRect = scroller.getBoundingClientRect()
      const line = Array.from(document.querySelectorAll('.cm-content .cm-line'))
        .find(el => el.textContent?.includes(text))
      if (!line) return false
      const rect = line.getBoundingClientRect()
      return rect.bottom > containerRect.top && rect.top < containerRect.bottom
    }, lastHeading.text), { timeout: 10_000 }).toBe(true)
  })

  test('DO-04: 滚回文首后，视口首行对应的标题项高亮', async () => {
    await ensurePanelExpanded()
    // 点击文首标题（源文行 0）：scrollToLine 最小滚动把该行定位到视口顶缘
    //（.cm-content 顶部内边距使 scrollTop 稳定在数十像素，而非精确 0）；
    // 滚动监听把首个可见行号写回 currentVisibleLine → activeOutlineLine 精确命中该标题行。
    // 阈值 500px：第二个标题在源文第 121 行（数千像素处），500px 内必然是首节区域
    await outlineItem(HEADINGS[0].text).click()
    await expect.poll(readScrollTop, { timeout: 10_000 }).toBeLessThan(500)
    const active = workspace.locator('.outline-item.is-active')
    await expect(active).toHaveCount(1)
    await expect(active.locator('.outline-text')).toHaveText(HEADINGS[0].text)
  })

  test('DO-05: 点击关闭按钮，面板折叠回指示器', async () => {
    await ensurePanelExpanded()
    await workspace.locator('.outline-close').click()
    // v-if/v-else 互斥：折叠后面板从 DOM 移除，指示器回归且标题计数不变
    await expect(workspace.locator('.outline-panel')).toHaveCount(0)
    await expect(workspace.locator('.outline-indicator')).toBeVisible()
    await expect(workspace.locator('.outline-indicator .indicator-count')).toHaveText(String(HEADINGS.length))
  })
})
