/** 编辑器 e2e 通用导航助手：分区快捷导航 + 树节点打开（逐级展开祖先目录）。
 *  「目录树路径 → 分区按钮文案」映射与展开逻辑只此一份，审计与表单两套 spec 共用。 */
import { expect, type Page } from '@playwright/test'

/** 树顶层目录名 → 分区快捷导航按钮文案（资料库的按钮文案为「资料」） */
const SECTION_LABELS: Record<string, string> = { 设计: '设计', 总纲: '总纲', 卷纲: '卷纲', 章纲: '章纲', 正文: '正文', 资料库: '资料' }

export function sectionFor(relPath: string): string {
  const top = relPath.split('/')[0]
  return SECTION_LABELS[top] ?? top
}

/** 经分区快捷导航 + 树节点打开文件（逐级展开祖先目录，含多级路径如 设计/角色设计/xxx.rel） */
export async function openWorkspaceFile(page: Page, relPath: string, sectionLabel = sectionFor(relPath)): Promise<void> {
  await page.locator('.section-btn').filter({ hasText: sectionLabel }).click()
  const segments = relPath.split('/')
  for (let depth = 1; depth < segments.length; depth++) {
    const childSel = `.file-tree-node[data-tree-path="${segments.slice(0, depth + 1).join('/')}"]`
    if (await page.locator(childSel).isVisible().catch(() => false)) continue
    const ancestorSel = `.file-tree-node[data-tree-path="${segments.slice(0, depth).join('/')}"]`
    if (!(await page.locator(ancestorSel).isVisible().catch(() => false))) continue
    await page.locator(ancestorSel).click()
    await expect(page.locator(childSel)).toBeVisible({ timeout: 5_000 }).catch(() => undefined)
  }
  await page.locator(`.file-tree-node[data-tree-path="${relPath}"]`).click()
}

/** 收起底部版本抽屉：抽屉常态折叠（44px 摘要条），点开后才遮住画布底部导致节点点击被拦截。
 *  本助手幂等地保证它处于折叠态（已是折叠则不做动作），并置用户开合意图，避免后续版本刷新重新展开 */
export async function collapseVersionDrawer(page: Page): Promise<void> {
  const collapse = page.locator('.timeline-collapse')
  for (let attempt = 0; attempt < 6; attempt++) {
    if ((await collapse.getAttribute('aria-expanded')) === 'true') {
      await collapse.click()
      await expect(collapse).toHaveAttribute('aria-expanded', 'false')
      return
    }
    await page.waitForTimeout(200)
  }
}

/** 展开底部版本抽屉（collapseVersionDrawer 的镜像）：底栏常态折叠，与版本列表/版本行交互前须先展开。
 *  幂等：已展开则不点（避免把刚打开的面板又收起来）。 */
export async function expandVersionDrawer(page: Page): Promise<void> {
  const collapse = page.locator('.timeline-collapse')
  if ((await collapse.getAttribute('aria-expanded')) === 'false') await collapse.click()
  await expect(collapse).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.timeline-body')).toBeVisible()
}

/** 收起右栏 AI 面板：截图与布局断言以「编辑器最大可视面」为准（对 AI 下指令用例会打开它） */
export async function closeAiPanel(page: Page): Promise<void> {
  const panel = page.locator('.workspace-panel')
  if (await panel.evaluate(el => el.classList.contains('open')).catch(() => false)) {
    await page.getByTestId('ai-assistant-btn').click()
    await expect(panel).not.toHaveClass(/open/)
  }
}

/** 键盘整值替换：全选后逐键键入（真实按键路径，覆盖受控输入/IME 之外的键入链路） */
export async function retype(input: import('@playwright/test').Locator, text: string): Promise<void> {
  await input.click()
  await input.press('Control+a')
  if (text === '') {
    await input.press('Delete')
    return
  }
  await input.pressSequentially(text)
}
