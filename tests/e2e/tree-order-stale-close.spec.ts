/**
 * 剧本项目 e2e：
 * - 根目录按剧本产出顺序展示（设计/总纲/集纲/剧本/伏笔 → 自定义目录 → 资料库 → 文件）；
 * - 剧本正文目录名为「剧本」；
 * - 项目写作参数弹窗保存后剧本统计栏即时刷新，未设置字段继承全局默认（单集时长 60-120）；
 * - 已打开文件被外部/AI 删除或移动后旧标签自动关闭。
 */
import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { NOVEL_CREATE_TIMEOUT_MS, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'

const screenplayName = '剧本排序与标签关闭验证'
const SCRIPT_SAMPLE = '〔集〕第1集 夜雨\n\n场1 内景 老宅书房 夜\n人物：沈砚\n\n> 雨点砸在窗棂上。\n\n沈砚：把灯点上。\n'
let session: ElectronSession
let workspace: Page

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

async function createScreenplayViaUI(page: Page, name: string): Promise<void> {
  await page.bringToFront()
  await page.locator('[data-testid="list-kind-tab-screenplay"]').click()
  await page.locator('.app-header').getByRole('button', { name: '新建剧本' }).click()
  const dialog = page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
  await expect(dialog).toBeVisible()
  await page.waitForTimeout(400)
  await dialog.locator('.n-radio__label').filter({ hasText: /^剧本$/ }).click()
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(name)
  const cards = page.locator('.novel-card').filter({ hasText: name })
  const before = await cards.count()
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect.poll(() => cards.count(), { timeout: NOVEL_CREATE_TIMEOUT_MS }).toBe(before + 1)
}

test.beforeAll(async () => {
  session = await launchElectronSession('tree-order-stale-close')
  await createScreenplayViaUI(session.page, screenplayName)
  const cwd = novelDir(session, screenplayName)
  for (const dir of ['总纲', '集纲', '伏笔', '剧本', '自定义']) {
    await mkdir(join(cwd, dir), { recursive: true })
  }
  await writeFile(join(cwd, '剧本', '0001-夜雨.script'), SCRIPT_SAMPLE, 'utf8')
  await writeFile(join(cwd, '剧本', '0002-雨夜.script'), SCRIPT_SAMPLE.replace('第1集', '第2集'), 'utf8')
  await writeFile(join(cwd, '自定义', '占位.md'), '# 占位\n', 'utf8')

  const opened = session.app.waitForEvent('window', { timeout: 15_000 }).catch(() => null)
  await session.page.locator('.novel-card').filter({ hasText: screenplayName }).getByRole('button', { name: '打开' }).click()
  const candidate = await opened
  workspace = candidate ?? await (async () => {
    const pages = session.app.windows()
    return pages.find(page => page.url().includes('/novel/'))!
  })()
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('剧本项目根目录按产出顺序展示，正文目录名为剧本', async () => {
  const names = await workspace.locator('.tree-content > .file-tree-node-wrapper > .file-tree-node .file-tree-name').allTextContents()
  expect(names.map(name => name.trim())).toEqual(['设计', '总纲', '集纲', '剧本', '伏笔', '自定义', '资料库', 'AGENTS.md'])
  const navLabels = await workspace.locator('.sidebar-sections .section-btn').allTextContents()
  expect(navLabels.map(label => label.trim())).toEqual(['设计', '总纲', '集纲', '剧本', '伏笔', '资料'])
})

test('项目写作参数保存后统计栏即时刷新，默认字段显示全局 60-120 区间', async () => {
  await workspace.locator('.file-tree-node[data-tree-path="剧本"]').click()
  const scriptNode = workspace.locator('.file-tree-node[data-tree-path="剧本/0001-夜雨.script"]')
  await expect(scriptNode).toBeVisible()
  await scriptNode.click()
  await expect(workspace.locator('.file-tab.active')).toContainText('0001-夜雨.script')
  const rangeRow = workspace.locator('.script-range-row')
  await expect(rangeRow).toContainText('60–120')
  await expect(rangeRow).not.toContainText('单场')

  await workspace.getByTestId('project-writing-params-btn').click()
  const dialog = workspace.getByTestId('project-writing-params-dialog')
  await expect(dialog).toBeVisible()
  await workspace.getByTestId('pwp-toggle-seconds').click()
  await workspace.locator('[data-testid="pwp-seconds-min"] input').fill('10')
  await workspace.locator('[data-testid="pwp-seconds-max"] input').fill('20')
  await workspace.getByTestId('pwp-save').click()
  await expect(dialog).toBeHidden()
  const stored = JSON.parse(await readFile(join(novelDir(session, screenplayName), '.inkmind', 'writing-params.json'), 'utf8')) as {
    screenplay?: { seconds?: string }
  }
  expect(stored.screenplay?.seconds).toBe('10-20')
  await expect(rangeRow).toContainText('10–20')
})

test('外部删除或移动已打开文件后旧标签自动关闭', async () => {
  const cwd = novelDir(session, screenplayName)
  const first = join(cwd, '剧本', '0001-夜雨.script')
  await rm(first)
  await expect(workspace.locator('.file-tab').filter({ hasText: '0001-夜雨.script' })).toHaveCount(0, { timeout: 15_000 })
  await expect(workspace.locator('.file-tree-node[data-tree-path="剧本/0001-夜雨.script"]')).toHaveCount(0, { timeout: 15_000 })
  expect(existsSync(first)).toBe(false)

  const second = workspace.locator('.file-tree-node[data-tree-path="剧本/0002-雨夜.script"]')
  await expect(second).toBeVisible()
  await second.click()
  await expect(workspace.locator('.file-tab.active')).toContainText('0002-雨夜.script')
  await rename(join(cwd, '剧本', '0002-雨夜.script'), join(cwd, '自定义', '0002-雨夜.script'))
  await expect(workspace.locator('.file-tab').filter({ hasText: '0002-雨夜.script' })).toHaveCount(0, { timeout: 15_000 })
})

test('用户主动重命名已打开文件时标签跟随新路径', async () => {
  await workspace.locator('.file-tree-node[data-tree-path="自定义"]').click()
  const moved = workspace.locator('.file-tree-node[data-tree-path="自定义/0002-雨夜.script"]')
  await expect(moved).toBeVisible({ timeout: 15_000 })
  await moved.click()
  await expect(workspace.locator('.file-tab.active')).toContainText('0002-雨夜.script')
  await moved.click({ button: 'right' })
  await workspace.locator('.tree-context-menu').getByRole('menuitem', { name: '重命名' }).click()
  const input = workspace.locator('.n-modal input').first()
  await input.fill('0002-改名.script')
  await input.press('Enter')
  await expect(workspace.locator('.file-tab.active')).toContainText('0002-改名.script', { timeout: 15_000 })
  await expect(workspace.locator('.file-tab').filter({ hasText: '0002-雨夜.script' })).toHaveCount(0)
})
