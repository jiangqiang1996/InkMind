/**
 * 代理作用域隔离 e2e（书号解耦与代理作用域契约 §3.3/§5）。
 * 列表页选择器只见 scope ∈ {list, both}；小说窗选择器只见 scope ∈ {novel, both}；
 * 设置页 IPC 改 scope 后两侧选择器刷新反映（重载窗口触发 loadAgents）。
 */
import { test, expect, type Page, type Locator } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI } from './helpers/workspace'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'

let AGENT: FactoryAgentLabels
let session: ElectronSession
const novelName = '作用域选择器验证'

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  session = await launchElectronSession('agent-scope-ui')
  await createNovelViaUI(session.page, novelName)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

/** 打开 n-select 下拉并收集选项文案（选项渲染在 portal 虚拟列表：首屏只挂载可见项，
 *  须滚动累加全部选项；选项渲染在 portal，须先展开） */
async function selectOptions(page: Page, selectLocator: Locator): Promise<string[]> {
  await selectLocator.click()
  const menu = page.locator('.n-base-select-menu')
  await expect(menu).toBeVisible({ timeout: 5_000 })
  const readOptions = async (): Promise<string[]> => page.locator('.n-base-select-option').allTextContents()
  let previous = ''
  await expect.poll(async () => {
    const current = (await readOptions()).join('\n')
    const stable = current === previous ? current : ''
    previous = current
    return stable
  }, { timeout: 2_000, intervals: [50] }).not.toBe('')
  const texts = new Set<string>()
  for (let round = 0; round < 8; round += 1) {
    for (const text of await page.locator('.n-base-select-option').allTextContents()) texts.add(text)
    const scrolled = await menu.evaluate(el => {
      const list = el.querySelector('.n-virtual-list') as HTMLElement | null
      if (!list) return false
      const before = list.scrollTop
      list.scrollTop = list.scrollHeight
      return list.scrollTop !== before
    })
    if (!scrolled) break
    await page.waitForTimeout(80)
  }
  await page.keyboard.press('Escape')
  return [...texts]
}

test('出厂作用域：列表页只见全局助手，小说窗只见小说域代理', async () => {
  // 列表页全局助手面板选择器（GLOBAL_LIST_AGENTS 裁决集）
  await session.page.locator('.ga-fab').click()
  const panel = session.page.locator('.ga-panel')
  await expect(panel).toBeVisible()
  const listOptions = await selectOptions(session.page, panel.locator('.chat-panel-agent'))
  expect(listOptions.some(option => option.startsWith('全局助手'))).toBe(true)
  expect(listOptions.some(option => option.startsWith(AGENT['novel-writer']))).toBe(false)
  await panel.getByRole('button', { name: '收起面板' }).click()

  // 小说窗右侧对话面板选择器（AGENT_LIST 裁决集）
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  const workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
  const novelOptions = await selectOptions(workspace, workspace.locator('.agent-select').first())
  expect(novelOptions.some(option => option.startsWith(AGENT['novel-writer']))).toBe(true)
  expect(novelOptions.some(option => option.startsWith('全局助手'))).toBe(false)
  // 收尾关窗：下一用例的「打开」需触发 window 事件（同小说重复打开仅聚焦既有窗，不产事件）
  await workspace.close()
})

test('设置页改 scope=both 也不破坏领域隔离：列表页仍只含全局域、工作台仍只含本领域', async () => {
  // 全量覆盖语义：只提交变更行，其余代理保持现值（settings.ts SETTINGS_SCOPES_SAVE）
  // 入参经序列化传进浏览器上下文：闭包捕获的 Node 侧变量在 page.evaluate 里不可见
  const saved = await session.page.evaluate(async (agentName: string) => await window.inkmind.settings.scopesSave({
    rows: [
      { agentId: 'novel-writer', agentName, scope: 'both' },
      { agentId: 'global', agentName: '全局助手', scope: 'both' },
    ],
  }), AGENT['novel-writer'])
  expect(saved.success).toBe(true)

  // 选择器在窗口挂载时加载：重载两侧窗口触发重读矩阵
  await session.page.reload()
  await session.page.waitForSelector('.novel-list-view')
  await session.page.locator('.ga-fab').click()
  const panel = session.page.locator('.ga-panel')
  await expect(panel).toBeVisible()
  const listOptions = await selectOptions(session.page, panel.locator('.chat-panel-agent'))
  expect(listOptions.some(option => option.startsWith(AGENT['novel-writer']))).toBe(false)
  await panel.getByRole('button', { name: '收起面板' }).click()

  // 列表页重载后小说窗句柄失效（窗口生命周期随列表窗重建）：重新打开取新句柄
  const reopened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: novelName }).getByRole('button', { name: '打开' }).click()
  const workspace = await reopened
  await workspace.waitForSelector('.workspace-shell')
  const novelOptions = await selectOptions(workspace, workspace.locator('.agent-select').first())
  expect(novelOptions.some(option => option.startsWith('全局助手'))).toBe(false)
})
