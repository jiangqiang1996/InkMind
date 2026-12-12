/**
 * 目录树选中态与标签页的联动契约（e2e）
 *
 * 三条语义，逐条钉死：
 * - T1 标签切换 → 树选中跟着走：点开多个文件标签后切标签，左侧高亮必须跟着换。
 *   此前只有树点击一侧同步 selectedPath，标签切换一侧不写，「点了标签 B、树还高亮 A」一直存在。
 * - T2 版本对比标签不抢树选中：用户选中某章后再看另一文件的版本对比，树选择必须留在该章。
 *   对比是「在两个版本之间看差异」，没有唯一对应的树条目，与「我现在在看哪个文件」不是一回事。
 * - T3 例外只有对比面，其余标签恒联动：角色档案这类画布标签恰好对应一个树条目，
 *   经标签栏切入时同样同步；切回文本标签后选择随之回到正文，不被档案标签钉死。
 *
 * 用例走「先落盘再开窗」的真实路径（不进编辑器手输，避免自动保存防抖与断言争时序）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { expandVersionDrawer } from './helpers/editor-nav'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const novelName = '树标签联动验证'
const CHAPTER_A = '正文/甲章.txt'
const CHAPTER_B = '正文/乙章.txt'
const CHARACTER_DOC = '设计/角色设计/主角.md'

let session: ElectronSession
let workspace: Page

/** 树节点的选中真源（FileTreeNode 同时给 class 与 aria-selected） */
function node(path: string) {
  return workspace.locator(`.file-tree-node[data-tree-path="${path}"]`)
}

async function expectSelected(path: string) {
  await expect(node(path), `${path} 应为树选中项`).toHaveAttribute('aria-selected', 'true')
  await expect(node(path)).toHaveClass(/is-selected/)
}

test.beforeAll(async () => {
  session = await launchElectronSession('tree-tab-linkage')
  await createNovelViaUI(session.page, novelName)
  const cwd = novelDir(session, novelName)
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(join(cwd, '设计/角色设计'), { recursive: true })
  await writeFile(join(cwd, CHAPTER_A), '甲章原稿。\n人物推门而入。', 'utf8')
  await writeFile(join(cwd, CHAPTER_B), '乙章原稿。\n雨停了。', 'utf8')
  await writeFile(join(cwd, CHARACTER_DOC), '# 主角\n\n主角档案写在这里。\n', 'utf8')

  const opened = session.app.waitForEvent('window', { timeout: 5_000 }).catch(() => null)
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  const candidate = await opened
  workspace = candidate && await candidate.locator('.workspace-shell').waitFor({ state: 'visible', timeout: 15_000 }).then(() => true).catch(() => false)
    ? candidate
    : await findWorkspaceWindow()
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  // 版本链种子：走产品自己的写入通道（editor.writeFile 落盘即留用户版本快照），
  // 让 T2 能从版本历史开出真实对比面而不依赖模型
  await workspace.evaluate(async ({ chapterA, originalA, revisedA }) => {
    await window.inkmind.editor.writeFile({ filePath: chapterA, content: originalA })
    await window.inkmind.editor.writeFile({ filePath: chapterA, content: revisedA })
  }, {
    chapterA: CHAPTER_A,
    originalA: '甲章原稿。\n人物推门而入。',
    revisedA: '甲章原稿。\n人物推门而入，抖落一身寒气。',
  })
})

async function findWorkspaceWindow(): Promise<Page> {
  for (let attempt = 0; attempt < 30; attempt++) {
    for (const win of session.app.windows()) {
      if (await win.locator('.workspace-shell').isVisible().catch(() => false)) return win
    }
    await session.page.waitForTimeout(100)
  }
  throw new Error('未找到小说工作台窗口')
}

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('T1 切换文件标签时目录树选中项跟着换', async () => {
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
  await node(CHAPTER_A).click()
  await expect(workspace.locator('.file-tab').filter({ hasText: '甲章.txt' })).toBeVisible()
  await expectSelected(CHAPTER_A)

  await node(CHAPTER_B).click()
  await expect(workspace.locator('.file-tab').filter({ hasText: '乙章.txt' })).toBeVisible()
  await expectSelected(CHAPTER_B)

  // 核心断言：两个标签都已打开，点回甲章标签，树选中必须从乙章切到甲章
  await workspace.locator('.file-tab').filter({ hasText: '甲章.txt' }).click()
  await expectSelected(CHAPTER_A)

  // 反向再走一轮，确认不是单向生效
  await workspace.locator('.file-tab').filter({ hasText: '乙章.txt' }).click()
  await expectSelected(CHAPTER_B)
})

test('T2 打开版本对比标签不抢目录树选中', async () => {
  // 先把树选中停在乙章，再从版本历史开出甲章的对比面；对比看完后树选择必须仍是乙章
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
  await node(CHAPTER_B).click()
  await expectSelected(CHAPTER_B)

  const history = workspace.getByRole('region', { name: '版本历史' })
  // 底栏常态折叠：与版本行交互前先展开（否则版本列表不渲染，行点不到）
  await expandVersionDrawer(workspace)
  await history.locator('.version-file-row').filter({ hasText: '甲章.txt' }).click()
  const targetVersionId = await workspace.evaluate(async chapterA => {
    const items = (await window.inkmind.agent.listVersions()).items.filter(item => item.filePath === chapterA)
    return items[items.length - 1].versionId
  }, CHAPTER_A)
  await history.locator(`.version-node[data-version-id="${targetVersionId}"]`).getByRole('button', { name: '查看差异', exact: true }).click()
  const surface = workspace.locator('.version-diff-surface')
  await expect(surface).toBeVisible({ timeout: 15_000 })
  await expectSelected(CHAPTER_B)

  // 关掉对比面回到乙章文件标签：树选中本就停在乙章，切换不应产生错位
  await workspace.locator('.file-tab').filter({ hasText: '乙章.txt' }).click()
  await expectSelected(CHAPTER_B)
})

test('T3 非 diff 标签恒联动：角色档案标签经标签栏切入也同步树选中', async () => {
  await node(CHAPTER_B).click()
  await expectSelected(CHAPTER_B)

  // 档案标签恰好对应一个树条目：经标签栏切入时树选中随之切换；
  // 再切回文本标签，档案标签未把选择钉死在档案上
  await workspace.locator('.section-btn').filter({ hasText: '正文' }).click()
  await node(CHAPTER_B).click()
  await expectSelected(CHAPTER_B)

  await workspace.locator('.section-btn').filter({ hasText: '设计' }).click()
  await node('设计/角色设计').click()
  await node(CHARACTER_DOC).click()
  await expect(workspace.locator('.file-tab').filter({ hasText: '主角.md' })).toBeVisible()
  await expectSelected(CHARACTER_DOC)

  // 切回文本标签：树选中回到乙章，档案标签未把选择钉死在档案上
  await workspace.locator('.file-tab').filter({ hasText: '乙章.txt' }).click()
  await expectSelected(CHAPTER_B)
})

test('T4 树过滤生效时「在文件树中定位」清掉过滤并显示目标', async () => {
  const search = workspace.locator('.sidebar-search input')
  await search.fill('乙章')
  await expect(node(CHAPTER_A), '过滤词不匹配甲章时应从过滤视图消失').toHaveCount(0)

  await workspace.getByRole('tab', { name: '甲章.txt', exact: true }).click({ button: 'right' })
  await workspace.locator('.tab-context-menu').getByRole('menuitem', { name: '在文件树中定位' }).click()

  // 目标不在过滤结果里：定位动作必须清掉过滤词再滚动选中，不能静默失败
  await expect(search).toHaveValue('')
  await expect(node(CHAPTER_A)).toBeVisible()
  await expectSelected(CHAPTER_A)
})
