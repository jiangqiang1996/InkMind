/**
 * 权限模式切换 e2e（工作台右栏对话面板 + 列表窗全局助手）
 *
 * 契约（AGENTS.md §3.4 权限模式）：
 *  - 列表窗全局助手 / 小说工作台右栏共用同一个 ChatApprovalSelect 下拉；
 *  - **落位在输入区底部工具行**（对话输入框下方），不占面板表头——与官方 composer 的
 *    permission 控件同处（`conversation.input.permission` 槽位在 InputBar 底部工具行内），
 *    输入侧档位（模型 / 思考档位 / 上下文挂载）都归输入区，表头只放会话级动作；
 *  - **四档与官方 ui-permission-presets 逐字一致**：仅可查看 / 工作区内修改 / 完全权限 /
 *    自动审查（实验档带 EXP 角标）；
 *  - 按钮显示的是**当前生效**的档位；完全权限与自动审查在选择前必须过风险确认；
 *  - 选择即落盘（settings.yaml 的 inkmind-approval 段），并对**下一次**工具调用起生效。
 *
 * 只断言「界面 ↔ 落盘 ↔ 跨窗口」三面，不触发真实模型调用（沙箱裁决由
 * tests/unit/agent/sandbox-enforcement.spec.ts、auto-review.spec.ts 与
 * integration/agent-read-then-write.spec.ts 覆盖）。
 */
import { test, expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL = '权限模式验收'
/** 出厂四档文案（defaults/constants.json approval.modes 的镜像；e2e 期望值刻意不与实现同源） */
const MODES = {
  readOnly: '仅可查看',
  workspaceWrite: '工作区内修改',
  fullAccess: '完全权限',
  auto: '自动审查',
} as const

let session: ElectronSession
let workspace: ElectronSession['page']

/** 读 settings.yaml 的权限段（落盘真源；界面与主进程都消费它） */
async function readPersistedMode(): Promise<string | null> {
  const file = join(session.workspaceRoot, '.inkmind', 'settings.yaml')
  let text: string
  try {
    text = await readFile(file, 'utf-8')
  } catch {
    return null
  }
  // 文件里还有其它段，只在 inkmind-approval 段内取 mode（全文正则盲取会命中别处的同名键）
  const section = text.split(/^inkmind-approval:\s*$/m)[1]
  if (!section) return null
  const body = section.split(/^\S/m)[0]
  const match = body.match(/^\s+mode:\s*['"]?([\w-]+)['"]?\s*$/m)
  return match ? match[1] : null
}

/** 主进程读到的生效模式（与界面显示必须同源） */
async function mainMode(): Promise<string> {
  return workspace.evaluate(async () => (await window.inkmind.approval.get()).mode)
}

/** 打开工作台右栏 AI 面板并等权限控件就绪 */
async function openChatPanel(): Promise<void> {
  const isOpen = await workspace.locator('.workspace-panel.open').count()
  if (!isOpen) await workspace.getByTestId('ai-assistant-btn').click()
  await expect(workspace.locator('.workspace-panel.open')).toHaveCount(1, { timeout: 20_000 })
  await expect(workspace.getByTestId('approval-mode-toggle')).toBeVisible({ timeout: 20_000 })
}

/** 点开下拉并选一档；需要风险确认的档位会走确认弹窗 */
async function selectMode(
  page: ElectronSession['page'],
  label: string,
  options: { confirm?: boolean } = {},
): Promise<void> {
  await page.getByTestId('approval-mode-toggle').click()
  const menu = page.locator('.n-dropdown-menu')
  await expect(menu).toBeVisible()
  await menu.getByText(label, { exact: true }).first().click()
  if (!options.confirm) return
  const dialog = page.getByTestId('approval-risk-dialog')
  await expect(dialog).toBeVisible()
  // 未勾选「我已了解风险」时确认按钮不可用（官方 RiskConfirmation 同款门槛）
  const confirm = dialog.getByTestId('approval-risk-confirm')
  await expect(confirm).toBeDisabled()
  await dialog.getByTestId('approval-risk-ack').click()
  await expect(confirm).toBeEnabled()
  await confirm.click()
  await expect(dialog).toBeHidden()
}

test.beforeAll(async () => {
  session = await launchElectronSession('approval-mode')
  await createNovelViaUI(session.page, NOVEL)
  const card = session.page.locator('.novel-card').filter({ hasText: NOVEL })
  const opened = session.app.waitForEvent('window')
  await card.getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  await workspace.bringToFront()
  await openChatPanel()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.describe('权限模式切换', () => {
  test('控件落在输入区底部工具行，不占面板表头', async () => {
    const toggle = workspace.getByTestId('approval-mode-toggle')
    // 落位：必须是输入区（.chat-input）内的控件
    await expect(workspace.locator('.chat-input [data-testid="approval-mode-toggle"]')).toHaveCount(1)
    // 反向断言：表头不再承载权限控件（输入侧档位不占表头宽度）
    await expect(workspace.locator('.chat-panel-header [data-testid="approval-mode-toggle"]')).toHaveCount(0)
    // 几何：在输入框文本域下沿之下（底部工具行），而不是在其上方
    const geometry = await workspace.evaluate(() => {
      const textarea = document.querySelector('.workspace-panel .chat-input textarea') as HTMLElement | null
      const control = document.querySelector('.chat-input [data-testid="approval-mode-toggle"]') as HTMLElement | null
      if (!textarea || !control) return null
      const box = textarea.getBoundingClientRect()
      const target = control.getBoundingClientRect()
      return { textareaBottom: box.bottom, controlTop: target.top, controlHeight: target.height }
    })
    expect(geometry).toBeTruthy()
    expect(geometry!.controlTop).toBeGreaterThanOrEqual(geometry!.textareaBottom)
    // 控件本身要有可点面积（弱化 chip 但不小于 24px 高）
    expect(geometry!.controlHeight).toBeGreaterThanOrEqual(24)
    await expect(toggle).toBeVisible()
  })

  test('出厂缺省 = 工作区内修改，按钮显示当前生效档位', async () => {
    const toggle = workspace.getByTestId('approval-mode-toggle')
    await expect(toggle).toContainText(MODES.workspaceWrite)
    // 无障碍名带当前档位（aria-label 覆盖按钮文本，必须自己补当前值）
    await expect(toggle).toHaveAttribute('aria-label', `权限模式，当前：${MODES.workspaceWrite}`)
    // 出厂态没有 settings.yaml：缺省值来自常量而不是磁盘
    expect(await mainMode()).toBe('workspace-write')
  })

  test('菜单四档都有可见文案，实验档带 EXP 角标', async () => {
    const toggle = workspace.getByTestId('approval-mode-toggle')
    await toggle.click()
    const menu = workspace.locator('.n-dropdown-menu')
    await expect(menu).toBeVisible()
    const rows = (await menu.locator('.n-dropdown-option').allTextContents()).map(text => text.trim())
    expect(rows).toHaveLength(4)
    for (const row of rows) expect(row.length).toBeGreaterThan(0)
    expect(rows[0]).toContain(MODES.readOnly)
    expect(rows[1]).toContain(MODES.workspaceWrite)
    expect(rows[2]).toContain(MODES.fullAccess)
    expect(rows[3]).toContain(MODES.auto)
    // 官方 EXP 角标只挂在自动审查上
    expect(rows[3]).toContain('EXP')
    expect(rows[0]).not.toContain('EXP')
    // 缺省工作区内修改：只有它带「当前」徽标
    await expect(menu.getByText('当前', { exact: true })).toHaveCount(1)
    expect(rows[1]).toContain('当前')
    await workspace.keyboard.press('Escape')
    await expect(menu).toBeHidden()
  })

  test('切到仅可查看：按钮更新 + 落盘（沙箱档位随之写入）', async () => {
    const toggle = workspace.getByTestId('approval-mode-toggle')
    await selectMode(workspace, MODES.readOnly)
    await expect(toggle).toContainText(MODES.readOnly)
    await expect.poll(readPersistedMode, { timeout: 15_000 }).toBe('read-only')
    await expect.poll(mainMode, { timeout: 15_000 }).toBe('read-only')
    await expect(workspace.getByText(/已切换为仅可查看/)).toBeVisible({ timeout: 15_000 })
  })

  test('切到完全权限：必须过风险确认（未勾选不可确认）', async () => {
    const toggle = workspace.getByTestId('approval-mode-toggle')
    // 点开下拉先不勾选：确认按钮应当是禁用的
    await toggle.click()
    const menu = workspace.locator('.n-dropdown-menu')
    await expect(menu).toBeVisible()
    await menu.getByText(MODES.fullAccess, { exact: true }).first().click()
    const dialog = workspace.getByTestId('approval-risk-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('确认启用完全权限')
    await expect(dialog.getByTestId('approval-risk-confirm')).toBeDisabled()
    await dialog.getByTestId('approval-risk-ack').click()
    await expect(dialog.getByTestId('approval-risk-confirm')).toBeEnabled()
    await dialog.getByTestId('approval-risk-confirm').click()
    await expect(dialog).toBeHidden()

    await expect(toggle).toContainText(MODES.fullAccess)
    await expect.poll(readPersistedMode, { timeout: 15_000 }).toBe('danger-full-access')
    await expect.poll(mainMode, { timeout: 15_000 }).toBe('danger-full-access')
    await expect(workspace.getByText(/已切换为完全权限/)).toBeVisible({ timeout: 15_000 })
  })

  test('自动审查同样是实验档：确认文案说明无沙箱与 token 成本', async () => {
    await workspace.getByTestId('approval-mode-toggle').click()
    const menu = workspace.locator('.n-dropdown-menu')
    await expect(menu).toBeVisible()
    await menu.getByText(MODES.auto, { exact: true }).first().click()
    const dialog = workspace.getByTestId('approval-risk-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('确认启用自动审查')
    // 官方说明的三要素：不使用沙箱、同一模型审查、消耗额外 token
    await expect(dialog).toContainText('不使用沙箱')
    await expect(dialog).toContainText('审查')
    await expect(dialog).toContainText('token')

    // 取消不改变任何状态
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(mainMode, { timeout: 15_000 }).toBe('danger-full-access')

    // 正式启用
    await selectMode(workspace, MODES.auto, { confirm: true })
    await expect(workspace.getByTestId('approval-mode-toggle')).toContainText(MODES.auto)
    await expect.poll(readPersistedMode, { timeout: 15_000 }).toBe('auto')
    await expect.poll(mainMode, { timeout: 15_000 }).toBe('auto')
  })

  test('跨窗口实时同步：列表窗全局助手切换后，工作台按钮跟着变', async () => {
    await session.page.bringToFront()
    const panel = session.page.locator('.ga-panel')
    if (!(await panel.isVisible().catch(() => false))) await session.page.locator('.ga-fab').click()
    await expect(panel).toBeVisible({ timeout: 20_000 })
    // 列表窗的权限控件同样落在输入区底部工具行（两个宿主共用 ChatInput → 同一落位）
    const listToggle = panel.locator('.chat-input').getByTestId('approval-mode-toggle')
    await expect(listToggle).toBeVisible({ timeout: 20_000 })
    await expect(panel.locator('.chat-panel-header').getByTestId('approval-mode-toggle')).toHaveCount(0)
    // 另一宿主读到的也是同一份落盘值（不是各自的本地缺省）
    await expect(listToggle).toContainText(MODES.auto)

    // 切回工作区内修改（无风险确认）
    await listToggle.click()
    const menu = session.page.locator('.n-dropdown-menu')
    await expect(menu).toBeVisible()
    await menu.getByText(MODES.workspaceWrite, { exact: true }).first().click()
    await expect(listToggle).toContainText(MODES.workspaceWrite)
    await expect.poll(readPersistedMode, { timeout: 15_000 }).toBe('workspace-write')

    // 工作台窗口不经任何交互即收到广播并更新（rendererConfigChanged kind=approvalMode）
    await expect(workspace.getByTestId('approval-mode-toggle')).toContainText(MODES.workspaceWrite, { timeout: 20_000 })
  })

  test('模式是工作空间级持久态：界面、主进程、磁盘三者同源', async () => {
    const [displayed, fromMain, onDisk] = await Promise.all([
      workspace.getByTestId('approval-mode-toggle').textContent(),
      mainMode(),
      readPersistedMode(),
    ])
    expect(fromMain).toBe('workspace-write')
    expect(onDisk).toBe('workspace-write')
    expect(displayed).toContain(MODES.workspaceWrite)
  })
})
