/**
 * 命令面板（CommandPalette.vue）E2E 测试。
 *
 * 覆盖宿主集成（EditorLayout：Ctrl+P → 文件模式，Ctrl+Shift+P → 命令模式）与面板自身交互：
 *   P1 文件模式：模糊过滤 + 高亮命中（.highlight-match），Enter 打开文件标签并加载编辑器内容。
 *   P2 文件模式：鼠标点击条目同样打开文件标签。
 *   P3 命令模式：快捷键 kbd 渲染（.shortcut-key / .shortcut-plus），执行「切换预览」出现 Markdown 预览。
 *   P4 空结果：无匹配查询展示 .palette-empty「未找到匹配项」。
 *   P5 关闭路径：Escape 关闭面板；点击遮罩（mask-closable）关闭面板。
 *   P6 键盘导航：ArrowDown/ArrowUp 移动 .is-selected 与 aria-selected，Enter 执行高亮项。
 */
import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { launchElectronSession, closeElectronSession, setViewport, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir, seedOutlineFile } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

let session: ElectronSession
let workspace: Page

const novelName = '命令面板小说'

/** 面板根节点（v-if 挂载：关闭后整体从 DOM 消失） */
function palette(page: Page) {
  return page.locator('.command-palette')
}

/** 打开命令面板并等待搜索框就绪（自动聚焦由组件 nextTick focus 完成） */
async function openPalette(keys: 'Control+p' | 'Control+Shift+p') {
  // 置前台：面板走 document 级快捷键 + 搜索框自动聚焦，背景窗的焦点与键盘派发会被
  // Chromium 节流（连续 ArrowDown 后高亮不动的形态），故每次开面板前先把窗口提到前台
  await workspace.bringToFront()
  // 焦点先落到工作区中部：document 级快捷键监听与全局查找面板同口径（global-search.spec.ts）；
  // 残留打开的面板会拦截该点击（模态遮罩覆盖工作区），先 Escape 收敛
  if (await palette(workspace).isVisible().catch(() => false)) await workspace.keyboard.press('Escape')
  await workspace.locator('.workspace-center').click()
  await workspace.keyboard.press(keys)
  await expect(palette(workspace)).toBeVisible({ timeout: 10_000 })
  const search = palette(workspace).locator('.palette-search')
  await expect(search).toBeFocused({ timeout: 10_000 })
  return search
}

test.beforeAll(async () => {
  session = await launchElectronSession('command-palette')
  await createNovelViaUI(session.page, novelName)
  // 新契约：初始目录为空；P1 依赖的 总纲/00-总纲.md 由测试在打开工作台前落盘
  await seedOutlineFile(session, novelName)
  const card = session.page.locator('.novel-card').filter({ hasText: novelName })
  const opened = session.app.waitForEvent('window')
  await card.getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await setViewport(session.app, workspace, { width: 2560, height: 1440 })
  await expect(workspace.locator('.workspace-sidebar .file-tree-node').first()).toBeVisible({ timeout: 15_000 })

  // 键盘导航需要 ≥2 个可命中文件（单匹配时 ArrowDown 索引不动，断言无鉴别力，同 tree-search-keynav 口径）。
  // 树内自然序（zh-CN 拼音序）：主线索甲(jiǎ) 排在 主线索乙(yǐ) 前，Enter 目标可预期
  const novelPath = novelDir(session, novelName)
  await workspace.evaluate(async () => {
    await window.inkmind.editor.createEntry({ parentPath: '总纲', name: '主线索甲.md', type: 'file' })
    await window.inkmind.editor.createEntry({ parentPath: '总纲', name: '主线索乙.md', type: 'file' })
    await window.inkmind.editor.writeFile({ filePath: '总纲/主线索甲.md', content: '# 主线索甲\n\n甲线索正文内容。' })
  })
  await expect.poll(() => existsSync(join(novelPath, '总纲', '主线索甲.md')) && existsSync(join(novelPath, '总纲', '主线索乙.md')), { timeout: 10_000 }).toBe(true)
  await workspace.reload()
  await expect(workspace.locator('.workspace-sidebar .file-tree-node').first()).toBeVisible({ timeout: 15_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('P1: Ctrl+P 打开文件模式，模糊过滤高亮命中，Enter 打开文件标签', async () => {
  const search = await openPalette('Control+p')
  // 模式徽标与无障碍语义
  await expect(palette(workspace).locator('.palette-mode-badge')).toHaveText('文件')
  await expect(palette(workspace)).toHaveAttribute('aria-label', '命令面板')
  await expect(search).toHaveAttribute('placeholder', '搜索文件...')

  // 种子文件（总纲/00-总纲.md）经模糊过滤唯一命中（'总纲' 会命中路径前缀同名的全部 3 个文件，
  // 查询需含文件名独有片段），名字命中字符逐字标亮（buildHighlightParts 每命中一字符一个 span）
  await search.fill('00-总纲')
  const items = palette(workspace).locator('.palette-item')
  await expect(items).toHaveCount(1, { timeout: 10_000 })
  await expect(items.first().locator('.item-primary')).toContainText('00-总纲.md')
  const nameHighlights = items.first().locator('.item-primary .highlight-match')
  await expect(nameHighlights).toHaveCount(5)
  expect((await nameHighlights.allTextContents()).join('')).toBe('00-总纲')

  // Enter 打开文件：面板关闭、标签出现、编辑器加载种子内容
  await search.press('Enter')
  await expect(palette(workspace)).toBeHidden({ timeout: 10_000 })
  await expect(workspace.locator('.file-tab').filter({ hasText: '00-总纲.md' })).toBeVisible({ timeout: 10_000 })
  const editor = workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 10_000 })
  await expect(editor).toContainText(`${novelName} - 总纲`, { timeout: 10_000 })
})

test('P2: 文件模式鼠标点击条目打开文件标签', async () => {
  const search = await openPalette('Control+p')
  await search.fill('主线索甲')
  const item = palette(workspace).locator('.palette-item').filter({ hasText: '主线索甲.md' }).first()
  await expect(item).toBeVisible({ timeout: 10_000 })
  await item.click()
  await expect(palette(workspace)).toBeHidden({ timeout: 10_000 })
  await expect(workspace.locator('.file-tab').filter({ hasText: '主线索甲.md' })).toBeVisible({ timeout: 10_000 })
  await expect(workspace.locator('.canvas-codemirror .cm-content[contenteditable="true"]')).toContainText('甲线索正文内容', { timeout: 10_000 })
})

test('P3: Ctrl+Shift+P 打开命令模式，kbd 快捷键渲染，执行「切换预览」生效', async () => {
  const search = await openPalette('Control+Shift+p')
  await expect(palette(workspace).locator('.palette-mode-badge')).toHaveText('命令')
  await expect(search).toHaveAttribute('placeholder', '输入命令...')

  // 基态首项「新建文件」的快捷键以 kbd 逐键渲染，键间以 + 连接
  const firstItem = palette(workspace).locator('.palette-item').first()
  await expect(firstItem.locator('.item-primary')).toContainText('新建文件')
  expect(await firstItem.locator('.shortcut-key').allTextContents()).toEqual(process.platform === 'darwin' ? ['⌘', '⇧', 'N'] : ['Ctrl', 'Shift', 'N'])
  await expect(firstItem.locator('.shortcut-plus')).toHaveCount(2)

  // 执行「切换预览」：当前标签为主线索甲.md（markdown），预览面出现且视图切换按钮同步
  await search.fill('切换预览')
  await expect(palette(workspace).locator('.palette-item')).toHaveCount(1, { timeout: 10_000 })
  await search.press('Enter')
  await expect(palette(workspace)).toBeHidden({ timeout: 10_000 })
  const preview = workspace.locator('.markdown-preview')
  await expect(preview).toBeVisible({ timeout: 10_000 })
  await expect(preview).toContainText('甲线索正文内容')
  await expect(workspace.locator('.view-switch button[aria-pressed="true"]')).toHaveText('预览')
})

test('P4: 无匹配查询展示空结果占位', async () => {
  const search = await openPalette('Control+p')
  await search.fill('zzz不存在的文件zzz')
  await expect(palette(workspace).locator('.palette-item')).toHaveCount(0)
  await expect(palette(workspace).locator('.palette-empty')).toBeVisible()
  await expect(palette(workspace).locator('.palette-empty')).toContainText('未找到匹配项')
  // 空态不会自动关闭面板：Escape 收敛，避免残留模态拦截后续用例的工作区点击
  await workspace.keyboard.press('Escape')
  await expect(palette(workspace)).toBeHidden({ timeout: 10_000 })
})

test('P5: Escape 与遮罩点击均可关闭面板', async () => {
  // Escape 关闭（面板自身 document 监听处理，宿主级联让位）
  const search = await openPalette('Control+p')
  await search.fill('总纲')
  await workspace.keyboard.press('Escape')
  await expect(palette(workspace)).toBeHidden({ timeout: 10_000 })

  // 遮罩点击关闭（mask-closable=true：naive modal clickoutside 生效）。
  // 视口左上角必在居中的面板之外；不能用 .n-modal-mask 的 click()（其几何中心被面板遮挡会命中面板本体）
  await openPalette('Control+p')
  await workspace.mouse.click(10, 10)
  await expect(palette(workspace)).toBeHidden({ timeout: 10_000 })
})

test('P6: ArrowDown/ArrowUp 移动高亮选中，Enter 执行高亮项', async () => {
  const search = await openPalette('Control+p')
  await search.fill('主线索')
  const items = palette(workspace).locator('.palette-item')
  await expect(items).toHaveCount(2, { timeout: 10_000 })
  // 命中项身份自证：结果集必须就是两条主线索文件（只断数量会在前序用例改了树展开态/
  // 过滤词时命中别的条目，键盘导航断的是另一个对象，断言失去意义）
  await expect(items.nth(0)).toContainText('主线索甲')
  await expect(items.nth(1)).toContainText('主线索乙')

  /**
   * 方向键 → 目标高亮位。两次约定：
   * ① 用 `search.focus()` + `page.keyboard.press` 而非 `locator.press`：后者内部自带一次
   *    focus，叠加面板 nextTick 的重聚焦后，事件可能落在已被 Vue 替换的旧节点上而冒泡不到
   *    document（面板的 keydown 监听挂在 document，表现就是按键完全无效）；
   * ② 有界重试：结果集固定 2 项且首/尾位是边界，重复按压被 clamp 天然幂等
   *    （ArrowDown 连按仍停在末位、ArrowUp 连按仍停在首位），不改变断言契约。
   */
  async function pressUntilSelected(key: 'ArrowDown' | 'ArrowUp', index: number) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await search.focus()
      await workspace.keyboard.press(key)
      const reached = await expect.poll(async () => highlightState(index), {
        timeout: attempt === 2 ? 10_000 : 1_500,
        intervals: [100],
      }).toBe(true).then(() => true).catch(() => false)
      if (reached) return
    }
    await expect.poll(async () => highlightState(index), { timeout: 10_000, intervals: [100] }).toBe(true)
  }

  /** 指定项的高亮态（`.is-selected` 与 `aria-selected` 同一状态两种呈现，必须同帧一起读） */
  async function highlightState(index: number): Promise<boolean> {
    const item = items.nth(index)
    const hasClass = (await item.getAttribute('class') ?? '').includes('is-selected')
    const aria = await item.getAttribute('aria-selected')
    return hasClass && aria === 'true'
  }

  /** 高亮态断言：class 与 aria 在同一轮里同时读，全对才通过（跨帧混合态曾确定性误报） */
  async function expectHighlight(index: number, selected = true) {
    await expect.poll(async () => {
      const item = items.nth(index)
      const hasClass = (await item.getAttribute('class') ?? '').includes('is-selected')
      const aria = await item.getAttribute('aria-selected')
      return hasClass === selected && aria === String(selected)
    }, { timeout: 10_000, intervals: [100] }).toBe(true)
  }

  // 键盘操作前把指针移出面板：面板居中，`.workspace-center` 的落点恰在面板体内，悬停条目会
  // 触发 mouseenter 直接改写 selectedIndex，把方向键刚移动的高亮又拽回悬停项（表现为
  // 「方向键按了没反应」，且随面板几何与时序偶发）。真实用户键盘操作同样不会把指针停在面板上
  await workspace.mouse.move(2, 2)

  // 新查询后高亮回到首项（自然序：主线索甲在前）
  await expectHighlight(0)
  await expectHighlight(1, false)

  // ArrowDown 移动到第二项
  await pressUntilSelected('ArrowDown', 1)
  await expectHighlight(1)
  await expectHighlight(0, false)

  // ArrowUp 回到首项
  await pressUntilSelected('ArrowUp', 0)
  await expectHighlight(0)

  // ArrowDown 后 Enter 执行高亮项：打开主线索乙.md
  await pressUntilSelected('ArrowDown', 1)
  await expectHighlight(1)
  await search.press('Enter')
  await expect(palette(workspace)).toBeHidden({ timeout: 10_000 })
  await expect(workspace.locator('.file-tab').filter({ hasText: '主线索乙.md' })).toBeVisible({ timeout: 10_000 })
})
