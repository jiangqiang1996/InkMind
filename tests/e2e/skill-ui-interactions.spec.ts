/**
 * 技能管理 / 代理配置两面板的交互 E2E
 *
 * 覆盖技能目录整改触及的交互面（不与 skill-disable.spec.ts 重叠，那组钉停用/启用与可见性链）：
 * 1. 代理配置：通用代理的技能只给说明（全集豁免，没有多选），工具绑定逐项可勾选且列表页分组不可见；
 * 2. 代理配置：其余代理的技能多选里，已停用技能置灰并带原因后缀，点不进选中区。
 *
 * 数据源：出厂 de-ai-flavor（列表里可见的普通技能）与 research-notes（写作代理未绑定的技能，
 * 用于验证「停用项点不进选中区」）。
 */

import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { readJson } from './helpers/workspace'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'
import { join } from 'node:path'
let AGENT: FactoryAgentLabels

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let session: ElectronSession
let settings: Page

/** 面板可见性探针技能（出厂普通技能） */
const PLAIN_SKILL = 'de-ai-flavor'
/** 写作代理未绑定的技能：用于验证「停用项点不进选中区」（已绑定的技能本就在标签里，分不清是否点击生效） */
const UNBOUND_SKILL = 'research-notes'

async function openSettingsWindow(): Promise<Page> {
  if (settings && !settings.isClosed()) return settings
  const opened = session.app.waitForEvent('window', { timeout: 15_000 })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
  return settings
}

/** 切面板：先把导航项滚进视口再点，并以目标面板根节点出现为切换完成信号。
 *  不用 nav-item.active 作信号——导航列独立滚动，滚出视口时点击落空会伪装成「没切过去」 */
async function gotoPanel(label: string, panelSelector: string): Promise<void> {
  await settings.bringToFront()
  const item = settings.locator('.settings-nav-item').filter({ hasText: label })
  await item.scrollIntoViewIfNeeded()
  await item.click()
  await expect(settings.locator(panelSelector)).toBeVisible({ timeout: 20_000 })
}

const SKILL_PANEL = '.skill-panel'
const AGENTS_PANEL = '.agents-prompt-panel'

/** 在虚拟列表下拉里逐屏滚动找到目标选项。
 *  naive-ui 的虚拟列表滚动容器是菜单内第一个 scrollHeight > clientHeight 的后代
 *  （实测为 .n-virtual-list，不是 .n-scrollbar-container），只渲染视口内的项。 */
async function scrollToOption(page: Page, optionSelector: string, text: string) {
  const menu = page.locator('.n-base-select-menu')
  await expect(menu).toBeVisible({ timeout: 10_000 })
  const target = page.locator(optionSelector).filter({ hasText: text })
  for (let step = 0; step < 15; step++) {
    if (await target.count() > 0 && await target.first().isVisible()) return target.first()
    const moved = await menu.evaluate((el) => {
      const scroller = Array.from(el.querySelectorAll('*')).find(node => node.scrollHeight > node.clientHeight + 2)
      if (!scroller) return false
      const before = scroller.scrollTop
      scroller.scrollTop = before + Math.max(1, scroller.clientHeight)
      return scroller.scrollTop !== before
    })
    if (!moved) break
    await page.waitForTimeout(200)
  }
  return target.first()
}

function bindingsPath(): string {
  return join(session.workspaceRoot, '.inkmind', 'agents', 'skill-bindings.json')
}

async function readDisabled(): Promise<string[]> {
  const raw = await readJson<{ disabled?: string[] }>(bindingsPath())
  return raw.disabled ?? []
}

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  session = await launchElectronSession('skill-ui-interactions')
  await openSettingsWindow()
  await gotoPanel('技能管理', SKILL_PANEL)
  await expect(settings.locator(`[data-testid="skill-row-${PLAIN_SKILL}"]`)).toBeVisible({ timeout: 20_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('代理配置：通用代理技能只给说明（全集豁免），工具绑定逐项可勾选且展示全部工具分组', async () => {
  await gotoPanel('代理配置', AGENTS_PANEL)
  const panel = settings.locator('.agents-prompt-panel')
  const agentItem = panel.locator('.agent-list-item').filter({ hasText: '小说通用代理' })
  await expect(agentItem).toBeVisible({ timeout: 20_000 })
  await agentItem.getByRole('button', { name: '设置' }).click()
  const modal = settings.locator('.agent-config-modal')
  await expect(modal).toBeVisible()

  // 技能栏：只有一句说明，没有 n-select
  const skillField = modal.locator('.field').filter({ hasText: '启用技能' })
  await expect(skillField.locator('.fixed-note')).toContainText('自动使用本领域全部已启用技能')
  await expect(skillField.locator('.n-base-selection')).toHaveCount(0)
  // 工具绑定栏：仅展示当前代理可绑定的通用工具与小说工具，不可绑定全局/剧本工具
  const toolField = modal.locator('.field').filter({ hasText: '工具绑定' })
  await expect(toolField.locator('.tool-group').first()).toBeVisible()
  await expect(toolField.locator('.tool-group').filter({ hasText: '通用工具' })).toHaveCount(1)
  await expect(toolField.locator('.tool-group').filter({ hasText: '小说工具' })).toHaveCount(1)
  await expect(toolField.locator('.tool-group').filter({ hasText: '全局工具' })).toHaveCount(0)
  await expect(toolField.locator('.tool-group').filter({ hasText: '剧本工具' })).toHaveCount(0)
  await expect(modal).toContainText('仅展示当前代理可绑定的通用工具与当前领域工具')

  await modal.getByRole('button', { name: '完成' }).click()
  await expect(modal).toBeHidden()
})

test('代理配置：其余代理的技能多选里，已停用技能置灰且点不进选中区', async () => {
  // 本用例自己制造一个停用态：下拉是虚拟列表，选项顺序随文件系统读序变，
  // 依赖某个特定技能落在视口内会脆。选一个写作代理未绑定的技能（research-notes），
  // 这样「点不进选中区」才可断言——已绑定的技能本来就在标签里，分不清是点击生效还是原样
  await gotoPanel('技能管理', SKILL_PANEL)
  const offRow = settings.locator(`[data-testid="skill-row-${UNBOUND_SKILL}"]`)
  await expect(offRow).toBeVisible({ timeout: 20_000 })
  await offRow.locator(`[data-testid="skill-switch-${UNBOUND_SKILL}"]`).click()
  await expect(offRow).toHaveClass(/skill-item-off/, { timeout: 20_000 })
  await expect.poll(readDisabled, { timeout: 20_000 }).toContain(UNBOUND_SKILL)

  await gotoPanel('代理配置', AGENTS_PANEL)
  const panel = settings.locator('.agents-prompt-panel')
  const writerItem = panel.locator('.agent-list-item').filter({ hasText: AGENT['novel-writer'] })
  await expect(writerItem).toBeVisible({ timeout: 20_000 })
  await writerItem.getByRole('button', { name: '设置' }).click()
  const modal = settings.locator('.agent-config-modal')
  await expect(modal).toBeVisible()

  const skillField = modal.locator('.field').filter({ hasText: '启用技能' })
  // 该技能未被写作代理绑定，标签里不应有它（停用不摘绑定，此处是「本来就没绑」）
  expect((await skillField.locator('.n-tag').allTextContents()).join(',')).not.toContain('资料研究')

  await skillField.locator('.n-base-selection').click()
  // 走选项的 label 渲染函数（不用 render-option，保留 naive-ui 的选项壳：内边距/悬停/置灰）
  const offOption = await scrollToOption(settings, '.n-base-select-option', '资料研究')
  // 停用态：naive 的禁用类 + 弱化配色 + 「已停用」原因后缀
  await expect(offOption).toHaveClass(/n-base-select-option--disabled/, { timeout: 10_000 })
  await expect(offOption).toContainText('已停用')
  await expect(offOption).toHaveCSS('cursor', 'not-allowed')
  await offOption.click({ force: true })
  await settings.waitForTimeout(500)
  // 禁用项点不进选中区
  const picked = await skillField.locator('.n-tag').allTextContents()
  expect(picked.join(','), '停用项不应能被选入').not.toContain('资料研究')

  await settings.keyboard.press('Escape')
  await modal.getByRole('button', { name: '完成' }).click()
  await expect(modal).toBeHidden()
})
