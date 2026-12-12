import { test, expect } from '@playwright/test'
import { launchElectronSession, closeElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, seedOutlineFile } from './helpers/workspace'

/**
 * 回归：编辑器滚动条锚定（vue-codemirror display:contents 踩坑）
 *
 * .v-codemirror 根节点带内联 style="display:contents"，scoped 的 .canvas-codemirror
 * 若依赖自身生成盒（width/flex/padding），这些属性会全部失效，.cm-editor 将按最长行
 * 内容撑宽（flex-basis:auto + min-width:auto），滚动条悬浮在纸张内部而非右缘。
 * 本测试程序化断言滚动宿主的几何关系，不依赖截图。
 */
test.describe('编辑器滚动条锚定', () => {
  let session: ElectronSession

  test.afterEach(async () => {
    await closeElectronSession(session)
  })

  test('cm-scroller 右缘贴合 writing-stage 右缘，且不随内容宽度漂移', async () => {
    session = await launchElectronSession('scroll-anchor')
    const novelName = '滚动锚定小说'
    await createNovelViaUI(session.page, novelName)
    // 新契约：初始目录为空；锚定用例的目标文档由测试自行落盘（打开工作台前）
    await seedOutlineFile(session, novelName)
    const opened = session.app.waitForEvent('window')
    await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
    const workspace = await opened

    // 目录树默认折叠：先展开「总纲」，再点击 00-总纲.md
    const sidebar = workspace.locator('.workspace-sidebar')
    await sidebar.locator('.file-tree-node.is-directory', { hasText: '总纲' }).first().click()
    await sidebar.locator('.file-tree-name', { hasText: '00-总纲.md' }).click()
    const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
    await expect(editor).toBeVisible({ timeout: 5_000 })
    await expect(workspace.locator('.writing-stage')).toBeVisible({ timeout: 10_000 })
    await editor.fill(['# 锚定测试'].concat(
      Array.from({ length: 80 }, (_, i) => `第 ${i} 行内容，附带一个特别长的行用来撑开内容宽度：${'长'.repeat(60)}`),
    ).join('\n'))
    // 轮询等待 CodeMirror 布局/测量稳定：竖向溢出出现且画布盒宽度连续两次轮询不变
    // （替代固定 waitForTimeout(600)，避免慢速 CI 上读到未稳定的几何）
    await workspace.waitForFunction(() => {
      const scroller = document.querySelector('.cm-scroller') as HTMLElement | null
      const canvas = document.querySelector('.canvas-codemirror') as HTMLElement | null
      if (!scroller || !canvas) return false
      if (scroller.scrollHeight <= scroller.clientHeight) return false
      const width = canvas.getBoundingClientRect().width
      const w = window as Window & { __canvasWidthProbe?: number }
      const stable = w.__canvasWidthProbe === width
      w.__canvasWidthProbe = width
      return stable
    }, { timeout: 10_000, polling: 100 })

    const geo = await workspace.evaluate(() => {
      const scroller = document.querySelector('.cm-scroller') as HTMLElement | null
      const stage = document.querySelector('.writing-stage') as HTMLElement | null
      const canvas = document.querySelector('.canvas-codemirror') as HTMLElement | null
      if (!scroller || !stage || !canvas) return null
      const sr = scroller.getBoundingClientRect()
      const tr = stage.getBoundingClientRect()
      const cr = canvas.getBoundingClientRect()
      const canvasStyle = getComputedStyle(canvas)
      const stageStyle = getComputedStyle(stage)
      return {
        scrollerRight: sr.right,
        stageRight: tr.right,
        canvasWidth: cr.width,
        canvasDisplay: canvasStyle.display,
        // 滚动宿主右缘相对纸张右缘的期望内缩量 = 画布右内边距 + 纸张右边框（动态推导）
        expectedRightInset: parseFloat(canvasStyle.paddingRight) + parseFloat(stageStyle.borderRightWidth),
        hasVerticalOverflow: scroller.scrollHeight > scroller.clientHeight,
        hasHorizontalOverflow: scroller.scrollWidth > scroller.clientWidth,
      }
    })
    expect(geo).not.toBeNull()

    // 核心断言：滚动宿主生成盒（display:contents 时 width=0）且充满纸张
    expect(geo!.canvasDisplay).not.toBe('contents')
    expect(geo!.canvasWidth).toBeGreaterThan(0)
    // 编辑器启用 lineWrapping（长行软换行是既有功能）：横向溢出不必然出现。
    // display:contents 回归防护由下方右缘锚定断言承担，无论是否横向溢出都必须成立；
    // 断言失败时输出 geo 全量几何数据（含 hasHorizontalOverflow）辅助诊断。
    expect(Math.abs(Math.abs(geo!.scrollerRight - geo!.stageRight) - geo!.expectedRightInset), JSON.stringify(geo)).toBeLessThanOrEqual(8)
    // 多行内容必然有竖向溢出（滚动条必然渲染）
    expect(geo!.hasVerticalOverflow).toBe(true)
  })
})
