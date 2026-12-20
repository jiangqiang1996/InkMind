/**
 * 技能停用与启用态 E2E（设置 → 技能管理面板）
 *
 * 覆盖用户可见的完整闭环：
 * 1. 停用：开关置 off → 行转灰 + 出现「已停用」说明 → 落盘 skill-bindings.json 的 disabled 段；
 * 2. 停用后对全部代理完全不可见：小说窗经 skill:for-agent 查绑定该技能的代理不再返回它
 *    （代理可见性查询是 novel 域通道，须从小说窗发起；通用代理走全集豁免，是最宽的观察口）；
 * 3. 恢复启用：开关回 on → disabled 段摘除该 id → 代理可见性恢复。
 *
 * 固定数据源：出厂技能 write-body 与 de-ai-flavor（均为无凭据依赖的普通技能）。
 * 断言以面板 data-testid + 磁盘落盘 + 小说窗 IPC 三源核对，不依赖具体 class 名之外的实现细节。
 */

import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, readJson } from './helpers/workspace'
import { join } from 'node:path'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let session: ElectronSession
let settings: Page
/** 小说窗句柄（代理可见性查询走 novel 域通道，跨用例保活） */
let novel: Page | null = null

/** 出厂样本：两个无凭据依赖的普通技能 */
const PLAIN_SKILL = 'write-body'
const SECOND_SKILL = 'de-ai-flavor'
const NOVEL_NAME = '技能停用验证'

async function openSettingsWindow(): Promise<Page> {
  if (settings && !settings.isClosed()) return settings
  const opened = session.app.waitForEvent('window', { timeout: 15_000 })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
  return settings
}

async function gotoPanel(label: string): Promise<void> {
  await settings.bringToFront()
  await settings.locator('.settings-nav-item').filter({ hasText: label }).click()
  await expect(settings.locator('.settings-nav-item.active')).toHaveText(label)
}

function bindingsPath(): string {
  return join(session.workspaceRoot, '.inkmind', 'agents', 'skill-bindings.json')
}

/** 磁盘读回停用清单（独立信息源，不信任面板自身状态） */
async function readDisabled(): Promise<string[]> {
  const raw = await readJson<{ disabled?: string[] }>(bindingsPath())
  return raw.disabled ?? []
}

/** 小说窗直调 skill:for-agent：停用后该技能对绑定代理彻底不可见。
 *  查通用代理（全集豁免，最宽观察口）：停用一项即从全集里消失 */
async function skillsForGeneral(): Promise<string[]> {
  expect(novel).not.toBeNull()
  if (!novel) return []
  return novel.evaluate(async () => {
    const result = await window.inkmind.skills.forAgent({ agentId: 'novel-general' })
    return result.skills.map(skill => skill.id)
  })
}

test.beforeAll(async () => {
  session = await launchElectronSession('skill-disable')
  await createNovelViaUI(session.page, NOVEL_NAME)
  const opened = session.app.waitForEvent('window', { timeout: 30_000 })
  await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
  novel = await opened
  await expect(novel.locator('.workspace-shell')).toBeVisible({ timeout: 30_000 })
  await openSettingsWindow()
  await gotoPanel('技能管理')
  await expect(settings.locator(`.skill-panel [data-testid="skill-row-${PLAIN_SKILL}"]`)).toBeVisible({ timeout: 20_000 })
})

test.afterAll(async () => {
  await novel?.close().catch(() => undefined)
  await closeElectronSession(session)
})

test('出厂样本技能都在列表里且处于启用态', async () => {
  for (const id of [PLAIN_SKILL, SECOND_SKILL]) {
    const row = settings.locator(`[data-testid="skill-row-${id}"]`)
    await expect(row).toBeVisible()
    await expect(row.locator('.skill-id')).toHaveText(id)
    // 启用态无提示行
    await expect(row.locator('.skill-state-hint')).toHaveCount(0)
  }
  await expect(settings.locator(`[data-testid="skill-row-${PLAIN_SKILL}"] .skill-name`)).toContainText('编写正文')
  // 出厂停用清单为空；两个普通技能对通用代理均可见（全集豁免）
  expect(await readDisabled()).toEqual([])
  const visible = await skillsForGeneral()
  expect(visible).toContain(PLAIN_SKILL)
  expect(visible).toContain(SECOND_SKILL)
})

test('停用普通技能：开关置 off、行转灰、落盘 disabled 段、对全部代理不可见', async () => {
  const row = settings.locator(`[data-testid="skill-row-${PLAIN_SKILL}"]`)
  await row.locator(`[data-testid="skill-switch-${PLAIN_SKILL}"]`).click()

  // 面板态：off 类 + 一句说明（不跳面板，说明就在行内）
  await expect(row).toHaveClass(/skill-item-off/, { timeout: 15_000 })
  await expect(row.locator('.skill-state-hint')).toBeVisible()
  // 磁盘态：停用清单含该 id
  await expect.poll(readDisabled, { timeout: 15_000 }).toContain(PLAIN_SKILL)
  // 代理可见性：通用代理走全集豁免，停用后立即从全集消失
  await expect.poll(skillsForGeneral, { timeout: 20_000 }).not.toContain(PLAIN_SKILL)
})

test('恢复启用：开关回 on、disabled 段摘除该 id、代理可见性恢复', async () => {
  const row = settings.locator(`[data-testid="skill-row-${PLAIN_SKILL}"]`)
  await row.locator(`[data-testid="skill-switch-${PLAIN_SKILL}"]`).click()

  await expect(row).not.toHaveClass(/skill-item-off/, { timeout: 15_000 })
  await expect(row.locator('.skill-state-hint')).toHaveCount(0)
  await expect.poll(readDisabled, { timeout: 15_000 }).not.toContain(PLAIN_SKILL)
  await expect.poll(skillsForGeneral, { timeout: 20_000 }).toContain(PLAIN_SKILL)
})

test('停用第二个技能：与第一个互不影响（逐项独立裁决）', async () => {
  const row = settings.locator(`[data-testid="skill-row-${SECOND_SKILL}"]`)
  await row.locator(`[data-testid="skill-switch-${SECOND_SKILL}"]`).click()

  await expect(row).toHaveClass(/skill-item-off/, { timeout: 15_000 })
  await expect.poll(readDisabled, { timeout: 15_000 }).toContain(SECOND_SKILL)
  await expect.poll(skillsForGeneral, { timeout: 20_000 }).not.toContain(SECOND_SKILL)
  // 另一技能保持启用：停用是逐技能裁决，不连带
  const other = await skillsForGeneral()
  expect(other).toContain(PLAIN_SKILL)

  // 收尾恢复，避免影响后续用例（serial 模式下不残留磁盘状态）
  await row.locator(`[data-testid="skill-switch-${SECOND_SKILL}"]`).click()
  await expect.poll(readDisabled, { timeout: 15_000 }).not.toContain(SECOND_SKILL)
})
