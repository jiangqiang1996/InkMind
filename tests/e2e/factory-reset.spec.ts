/**
 * 全局恢复出厂设置 E2E（设置 → 备份与迁移 → 恢复出厂设置）。
 *
 * 覆盖产品契约（AGENTS.md 工作空间语义 + 用户需求：清全部自定义设置，不动小说产物）：
 *   FR-01 面板渲染与取消确认：危险操作卡与三卡片齐备、确认文案含边界声明；取消后零改动。
 *   FR-02 执行：清盘 + 出厂重种子落盘（自定义提示词/残留文件/settings.yaml 清除、出厂文件回归）；
 *         .inkmind 全部条目（含历史遗留文件）一并清除；
 *         AGENTS.md 重置为出厂；对话附件目录清除；小说目录与记录、列表卡片不受影响；
 *         界面偏好复位（config.json uiPreferences/defaultAuthorName）；共享 localStorage 清空；
 *         测试会话不重启（成功提示为「已恢复」而非「即将重启」）。
 *   依赖：e2e 以 NODE_ENV=test 启动 → 重启段返回 restarted:false（不 relaunch 进程）。
 */
import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchElectronSession, closeElectronSession, navigateTo, projectRoot, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, seedBodyChapter, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const FACTORY = JSON.parse(
  await readFile(resolve(dirname(fileURLToPath(import.meta.url)), '../../defaults/constants.json'), 'utf-8'),
) as {
  factoryReset: { ui: Record<string, string> }
  settings: { ui: { cancel: string } }
}
const FR_UI = FACTORY.factoryReset.ui
const LEGACY_FILE = '.legacy-state'

const NOVEL_NAME = '出厂重置验证书'
const BODY_FILE = '0001-开端.txt'
const BODY_CONTENT = '第一章：这段正文必须在恢复出厂设置后原样保留。'
const AGENT_PRESETS_SENTINEL = 'E2E 自定义基础提示词（应被出厂重置清除）'
const AGENTS_SENTINEL = '文风基线：E2E 冷硬（应被出厂重置清除）。'
const LEGACY_SENTINEL = 'legacy-state'
const LS_SENTINEL_KEY = 'e2e-factory-reset-sentinel'

let session: ElectronSession
let page: Page

test.beforeAll(async () => {
  session = await launchElectronSession('factory-reset')
  page = session.page

  // 前置 1：建一本小说（含正文产物），后续断言小说产物全程不动
  await createNovelViaUI(page, NOVEL_NAME)
  await seedBodyChapter({ workspaceRoot: session.workspaceRoot, configFile: session.configFile }, NOVEL_NAME, BODY_FILE, BODY_CONTENT)

  // 前置 2：在工作空间里铺自定义设置与 sentinel（全部应被重置清除 / 保留）
  const inkmindDir = join(session.workspaceRoot, '.inkmind')
  await writeFile(join(inkmindDir, 'agent-presets.yml'), `- id: inkmind-system-prompt\n  name: '@deepseek-ai/dsh-system-prompt'\n  config:\n    personaSuffix: '${AGENT_PRESETS_SENTINEL}'\n`, 'utf-8')
  await writeFile(join(inkmindDir, 'settings.yaml'), 'inkmind-mcp:\n  servers: {}\n', 'utf-8')
  await writeFile(join(inkmindDir, '用户残留文件.txt'), 'stray', 'utf-8')
  await writeFile(join(inkmindDir, LEGACY_FILE), LEGACY_SENTINEL, 'utf-8')
  await writeFile(join(session.workspaceRoot, 'AGENTS.md'), `# 自定义指令\n\n${AGENTS_SENTINEL}\n`, 'utf-8')
  await mkdir(join(session.workspaceRoot, 'attachments', 'v1'), { recursive: true })
  await writeFile(join(session.workspaceRoot, 'attachments', 'v1', 'e2e.bin'), 'attachment', 'utf-8')
  await mkdir(join(session.workspaceRoot, 'cache', 'attachments'), { recursive: true })
  await writeFile(join(session.workspaceRoot, 'cache', 'attachments', 'cache.bin'), 'cache', 'utf-8')

  // 前置 3：应用配置注入界面偏好定制（重置后应复位，workspaceRoot/novels 保留）
  const config = JSON.parse(await readFile(session.configFile, 'utf-8')) as Record<string, unknown>
  config.uiPreferences = { themeVariant: 'dark', themePalette: 'amber' }
  config.defaultAuthorName = 'E2E 旧作者名'
  await writeFile(session.configFile, JSON.stringify(config, null, 2), 'utf-8')

  // 前置 4：进入设置「备份与迁移」面板
  await navigateTo(page, '#/settings')
  await expect(page.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })
  await page.locator('.settings-nav').getByText('备份与迁移', { exact: true }).first().click()
  await expect(page.locator('.transfer-panel')).toBeVisible({ timeout: 10_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('FR-01: 危险操作卡渲染、确认文案含边界声明；取消后零改动', async () => {
  await expect(page.locator('.transfer-card')).toHaveCount(3)
  const resetButton = page.locator('[data-testid="settings-factory-reset-btn"]')
  await expect(resetButton).toBeEnabled()
  await expect(page.locator('.transfer-card-danger')).toContainText(FR_UI.cardLabel)
  await expect(page.locator('.transfer-card-danger')).toContainText('小说与全部创作产物不受影响')

  // 弹确认框看边界声明后取消：不改动任何文件
  await resetButton.click()
  const dialog = page.locator('.n-dialog').filter({ hasText: FR_UI.confirmTitle })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await expect(dialog).toContainText('小说与全部创作产物不受影响')
  await dialog.getByRole('button', { name: FACTORY.settings.ui.cancel }).click()
  await expect(dialog).toBeHidden({ timeout: 5_000 })
  await expect(page.locator('.transfer-message')).toHaveCount(0)
  // 取消路径零改动
  const agentPresets = await readFile(join(session.workspaceRoot, '.inkmind', 'agent-presets.yml'), 'utf-8')
  expect(agentPresets).toContain(AGENT_PRESETS_SENTINEL)
  expect(existsSync(join(session.workspaceRoot, 'attachments'))).toBe(true)
})

test('FR-02: 执行恢复出厂设置——清设置、不动小说产物、不重启', async () => {
  // localStorage 哨兵（clear() 全量清空的取证点）
  await page.evaluate(key => localStorage.setItem(key, 'before-reset'), LS_SENTINEL_KEY)

  await page.locator('[data-testid="settings-factory-reset-btn"]').click()
  const dialog = page.locator('.n-dialog').filter({ hasText: FR_UI.confirmTitle })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.getByRole('button', { name: FR_UI.confirmAction }).click()

  // 成功回执：测试会话不重启 → 文案为 done（而非 restarting），证明重启段走了 restarted:false
  const message = page.locator('.transfer-message')
  await expect(message).toBeVisible({ timeout: 60_000 })
  await expect(message).toHaveClass(/success/)
  await expect(message).toContainText(FR_UI.done)
  await expect(page.locator('.transfer-panel')).toBeVisible()

  const inkmindDir = join(session.workspaceRoot, '.inkmind')
  // 自定义设置清除 + 出厂文件回归（代理配置与捆绑出厂文件逐字一致）
  expect(await readFile(join(inkmindDir, 'agent-presets.yml'), 'utf-8')).toBe(
    await readFile(join(projectRoot, 'defaults', 'agent-presets.yml'), 'utf-8'),
  )
  expect(existsSync(join(inkmindDir, 'settings.yaml'))).toBe(false)
  expect(existsSync(join(inkmindDir, '用户残留文件.txt'))).toBe(false)
  expect(existsSync(join(inkmindDir, '.seed-marker.json'))).toBe(true)

  // 历史遗留的点文件同样属于 .inkmind 自定义内容：恢复出厂后不得残留
  expect(existsSync(join(inkmindDir, LEGACY_FILE))).toBe(false)

  // AGENTS.md 重置为出厂（与捆绑出厂文件逐字一致）
  expect(await readFile(join(session.workspaceRoot, 'AGENTS.md'), 'utf-8')).toBe(
    await readFile(join(projectRoot, 'defaults', 'AGENTS.md'), 'utf-8'),
  )

  // 对话附件目录清除
  expect(existsSync(join(session.workspaceRoot, 'attachments'))).toBe(false)
  expect(existsSync(join(session.workspaceRoot, 'cache', 'attachments'))).toBe(false)

  // 小说产物（书内正文与目录）原样保留
  const dir = novelDir({ workspaceRoot: session.workspaceRoot, configFile: session.configFile }, NOVEL_NAME)
  expect(await readFile(join(dir, '正文', BODY_FILE), 'utf-8')).toBe(BODY_CONTENT)

  // 界面偏好复位；workspaceRoot 与 novels 记录保留
  const config = JSON.parse(await readFile(session.configFile, 'utf-8')) as {
    workspaceRoot: string
    novels: Array<{ name: string }>
    uiPreferences: Record<string, unknown>
    defaultAuthorName: string
  }
  expect(config.workspaceRoot).toBe(session.workspaceRoot)
  expect(config.novels.map(novel => novel.name)).toContain(NOVEL_NAME)
  expect(config.uiPreferences).toEqual({})
  expect(config.defaultAuthorName).toBe('')

  // 共享 localStorage 已被清空（哨兵消失）
  expect(await page.evaluate(key => localStorage.getItem(key), LS_SENTINEL_KEY)).toBeNull()

  // 回到列表：小说卡片仍在（记录与目录都未动）
  await navigateTo(page, '#/')
  await expect(page.locator('.novel-card').filter({ hasText: NOVEL_NAME })).toBeVisible({ timeout: 20_000 })
})
