/**
 * 专项 E2E：自定义代理「可用工具」下拉必须能多选，且选中项互不覆盖、如实落盘。
 *
 * 钉的用户报出的缺陷：「下拉有选项，但是所有选项看起来只能选中一个，不管选哪一个，
 * 他都是选的同一个。」真因不在组件而在选项派生：分组曾产出 `{ label, options }`，
 * 而 naive-ui 判定分组只看 `option.type === 'group'`、子项从 `childrenField`（默认
 * `children`）取。缺了这两个字段，分组对象被当成叶子选项——子项一个都不渲染，
 * 且叶子选项的 value 恒为 undefined，于是点任意一行都在勾选同一个 undefined。
 * 修法见 renderer/utils/tool-options.ts（产出 naive 的 SelectGroupOption 契约形态）。
 *
 * 三条断言：
 *   CA-1 展开后确有**叶子选项**（修复前恒为 0，只剩分组标题行）；
 *   CA-2 连点两个不同叶子选项 → 标签累计为 2 个且互不相同（不被同一个值覆盖）；
 *   CA-3 保存后注册表里是两个不同工具名（跨 IPC 结构化克隆后仍逐项独立）。
 *
 * 前置：工具目录来自 dsh 运行期注册表，只有会话侧真正装载运行时后才有内容，
 * 故先建书 → 开工作台 → 发一条消息（模型不可达会失败，但运行时已装载、工具已注册）。
 * 本仓无任何 e2e 覆盖过该下拉，故此处自带播种步骤。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI } from './helpers/workspace'
import { mockAuthMap } from './helpers/mock-credentials'

test.setTimeout(180_000)

let session: ElectronSession
let settings: Page

test.beforeAll(async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-ca-tools-'))
  await mkdir(join(workspaceRoot, '.inkmind', 'local'), { recursive: true })
  // 假供应商只为把运行时装载起来（baseUrl 不可达，消息会失败——本例不校验模型链路）
  await writeFile(join(workspaceRoot, '.inkmind', 'models.json'), JSON.stringify({
    providers: [{ id: 'ca', name: 'CA', baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', models: [{ id: 'ca-model', name: 'CA Model' }] }],
  }, null, 2), 'utf-8')
  session = await launchElectronSession('custom-agent-tools', { workspaceRoot })
  await writeFile(join(workspaceRoot, '.inkmind', 'local', 'auth.json'), JSON.stringify(await mockAuthMap(session.app, 'ca'), null, 2), 'utf-8')
  await writeFile(join(workspaceRoot, '.inkmind', 'model-bindings.json'), JSON.stringify({
    defaultModelId: 'ca:ca-model',
    bindings: [{ agentId: 'novel-writer', modelId: 'ca:ca-model' }],
  }, null, 2), 'utf-8')

  await createNovelViaUI(session.page, '工具多选验证')
  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').first().getByRole('button', { name: '打开' }).click()
  const workspace = await opening
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
  const input = workspace.locator('textarea').first()
  await input.fill('装载运行时')
  await input.press('Enter')
  await workspace.waitForTimeout(6000)

  const settingsOpened = session.app.waitForEvent('window', { timeout: 15_000 })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await settingsOpened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('CA-1~3: 工具下拉能多选、互不覆盖并如实落盘', async () => {
  await settings.locator('.settings-nav-item').filter({ hasText: '自定义代理' }).click()
  await settings.locator('.custom-agents-panel').getByRole('button', { name: '新建自定义代理' }).first().click()
  const dialog = settings.locator('.n-modal')
  await expect(dialog).toBeVisible()
  await dialog.getByPlaceholder('小写字母开头，仅含字母数字与连字符').fill('ca-tools')
  await dialog.getByPlaceholder('展示在选择器中的名称').fill('工具多选代理')
  await dialog.locator('textarea').first().fill('验证工具多选')

  const toolSelect = dialog.locator('.n-form-item').filter({ hasText: '可用工具' }).locator('.n-select')
  await expect(toolSelect).toBeVisible()
  await toolSelect.click()
  const menu = settings.locator('.n-base-select-menu')
  await expect(menu).toBeVisible()

  // CA-1 叶子选项必须存在（修复前恒为 0：只剩分组标题行，每行的 value 都是 undefined）
  const leaves = menu.locator('.n-base-select-option--grouped')
  await expect(leaves.first()).toBeVisible()
  const leafCount = await leaves.count()
  expect(leafCount, '工具下拉没有任何叶子选项（分组未被识别）').toBeGreaterThanOrEqual(2)

  // CA-2 连点两个不同叶子选项：标签应累计为 2 个且互不相同
  const firstText = (await leaves.nth(0).innerText()).trim()
  await leaves.nth(0).click()
  await expect(toolSelect.locator('.n-tag')).toHaveCount(1)
  if (!(await menu.isVisible())) await toolSelect.click()
  const secondText = (await leaves.nth(1).innerText()).trim()
  await leaves.nth(1).click()
  await expect(toolSelect.locator('.n-tag')).toHaveCount(2)
  const tags = (await toolSelect.locator('.n-tag').allInnerTexts()).map(text => text.trim())
  expect(tags[0]).toBe(firstText)
  expect(tags[1]).toBe(secondText)
  expect(new Set(tags).size, '两个不同选项选出了同一个值').toBe(2)

  // CA-3 落盘：注册表里是两个不同工具名（跨 IPC 克隆后仍逐项独立）
  // 先收起下拉面板（naive-ui 多选选完仍展开，浮层会挡住「保存」按钮的点击）：
  // 点面板内的中性区域触发「点外部关闭」，比按 Escape 稳（浮层的键盘归属随焦点走）
  await dialog.locator('.n-form-item-label').first().click()
  await expect(menu).toBeHidden({ timeout: 5_000 })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(settings.locator('.custom-agent-row').filter({ hasText: 'ca-tools' })).toBeVisible({ timeout: 15_000 })

  const listed = await settings.evaluate(async () => window.inkmind.customAgents.list())
  const record = listed.agents.find(agent => agent.id === 'ca-tools')
  expect(record, '保存后注册表里没有该代理').toBeTruthy()
  expect(record?.tools).toHaveLength(2)
  expect(new Set(record?.tools).size, '落盘的工具名出现重复').toBe(2)
  expect(session.consoleErrors).toEqual([])
})