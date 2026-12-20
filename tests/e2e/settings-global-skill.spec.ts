/**
 * settings-global-skill E2E 测试 - 全局设置与技能管理面板
 *
 * 覆盖：
 * - GlobalInstructionsPanel：代理指令保存（settings.globalSave instructions → 工作空间根 AGENTS.md 落盘）
 * - McpAccessPanel：MCP 配置渲染层 JSON 预校验（非法 JSON 弹 alert 且拦截落盘）与合法保存（工作空间 .inkmind/settings.yaml inkmind-mcp 段落盘）
 * - SkillPanel：mock 目录选择器从固件目录安装技能 + popconfirm 卸载（列表与工作空间 skills/ 目录同步移除）
 * - AgentsPromptPanel 工具绑定：代理设置弹窗内取消勾选工具 → 保存 → 工作空间 agents/tool-bindings.json 落盘
 *   （驱动 settings.toolBindingsSave 通道）
 *
 * 分辨率：设置窗口默认 1280x720；全部路径断言以面板提示文本（文件：…）为真源，不硬编码用户目录
 */

import { test, expect, type Locator, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { readJson } from './helpers/workspace'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

let session: ElectronSession
let settings: Page

// 技能固件：临时源目录 + 清单常量（id 须符合 skills-manager SAFE_ID：字母/数字/下划线/连字符/中文）
const SKILL_ID = 'e2e-fixture-skill'
const SKILL_NAME = 'E2E 固件技能'
let fixtureRoot: string

/** 打开设置窗口（主进程单例窗口：经列表页顶栏「设置」按钮 IPC 创建），已打开则复用 */
async function openSettingsWindow(): Promise<Page> {
  if (settings && !settings.isClosed()) return settings
  const opened = session.app.waitForEvent('window', { timeout: 15_000 })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
  return settings
}

/** 左侧导航切换面板：以 active 类高亮为切换完成的确定性信号（不依赖固定等待） */
async function gotoPanel(label: string): Promise<void> {
  await settings.locator('.settings-nav-item').filter({ hasText: label }).click()
  await expect(settings.locator('.settings-nav-item.active')).toHaveText(label)
}

async function readHintFilePath(hint: Locator): Promise<string> {
  const text = ((await hint.textContent()) ?? '').trim()
  // Windows 路径可能含空格：取「文件：」之后到行尾的全部内容（非贪婪 + 尾随空白剔除）
  const match = /文件：\s*(.+?)\s*$/.exec(text)
  expect(match, `提示文本未包含「文件：<路径>」: ${text}`).not.toBeNull()
  return match![1]
}

test.beforeAll(async () => {
  session = await launchElectronSession('settings-global-skill')
  await openSettingsWindow()
})

test.afterAll(async () => {
  // 技能固件源目录为测试自建临时目录：无论用例成败均清理，避免 temp 泄漏
  await rm(fixtureRoot, { recursive: true, force: true }).catch(() => undefined)
  await closeElectronSession(session)
})

// ==================== 代理指令面板 ====================

test('代理指令：保存指令落盘工作空间 AGENTS.md 并重开面板回显', async () => {
  await gotoPanel('代理指令')
  const panel = settings.locator('.global-instructions-panel')
  const textarea = panel.locator('.instructions-section textarea')
  // globalState 加载完成后才渲染编辑区（加载中为骨架屏）
  await expect(textarea).toBeVisible({ timeout: 15_000 })

  const instructionsPath = await readHintFilePath(panel.locator('.instructions-hint'))
  expect(instructionsPath.endsWith('AGENTS.md'), `指令落盘路径应为 AGENTS.md: ${instructionsPath}`).toBe(true)

  // 保存按钮仅在草稿脏（与已存值不同）时可用
  const saveBtn = panel.getByRole('button', { name: '保存指令' })
  await expect(saveBtn).toBeDisabled()

  const instructionsText = '全局 E2E 指令：所有输出使用简体中文，历史题材先核对资料库。'
  await textarea.fill(instructionsText)
  await expect(saveBtn).toBeEnabled()
  await saveBtn.click()
  await expect(settings.locator('.n-message').filter({ hasText: '代理指令已保存' })).toBeVisible({ timeout: 10_000 })

  // 磁盘为独立信息源：主进程写入提示路径所示文件（内容为 trim 后正文 + 换行）
  await expect.poll(() => readFile(instructionsPath, 'utf-8')).toContain(instructionsText)

  // 重开面板（导航离开再回来触发重新挂载 + loadGlobal）应回显持久化值
  await gotoPanel('作品存放目录')
  await gotoPanel('代理指令')
  const reopened = settings.locator('.global-instructions-panel .instructions-section textarea')
  await expect(reopened).toBeVisible({ timeout: 15_000 })
  // 落盘文件带结尾换行，loadGlobal 原样回显：以包含匹配断言持久化正文
  await expect(reopened).toHaveValue(new RegExp(instructionsText.slice(0, 12)), { timeout: 15_000 })
})

// ==================== MCP 接入面板 ====================

test('全局 MCP：非法 JSON 预校验拦截保存，合法 JSON 保存落盘 settings.yaml', async () => {
  await gotoPanel('MCP 接入')
  const panel = settings.locator('.mcp-access-panel')
  const textarea = panel.locator('textarea')
  await expect(textarea).toBeVisible({ timeout: 15_000 })

  const mcpPath = await readHintFilePath(panel.locator('[data-testid="mcp-config-path"]'))
  expect(mcpPath.endsWith('settings.yaml'), `MCP 落盘路径应为 settings.yaml: ${mcpPath}`).toBe(true)

  const saveBtn = panel.getByRole('button', { name: '保存 MCP 配置' })
  await expect(saveBtn).toBeDisabled()

  // 非法 JSON：点击保存被渲染层预校验拦截 → 错误 alert 展示，且配置文件不落盘
  await textarea.fill('{ 这不是合法 JSON')
  await expect(saveBtn).toBeEnabled()
  await saveBtn.click()
  await expect(panel.locator('.n-alert').filter({ hasText: 'MCP 配置不是合法 JSON' })).toBeVisible()
  expect(existsSync(mcpPath), '预校验拦截后 settings.yaml 不应被创建').toBe(false)

  // 合法 JSON：编辑草稿即清除预校验错误，保存成功 toast + settings.yaml inkmind-mcp 段落盘
  const validMcp = JSON.stringify({ servers: {} }, null, 2)
  await textarea.fill(validMcp)
  await expect(panel.locator('.n-alert').filter({ hasText: 'MCP 配置不是合法 JSON' })).toHaveCount(0)
  await saveBtn.click()
  await expect(settings.locator('.n-message').filter({ hasText: 'MCP 配置已保存并重连' })).toBeVisible({ timeout: 10_000 })

  await expect.poll(async () => YAML.parse(await readFile(mcpPath, 'utf-8'))).toEqual({ 'inkmind-mcp': { servers: {} } })
})

// ==================== 技能管理面板 ====================

test('技能管理：从 mock 目录安装固件技能并经 popconfirm 卸载', async () => {
  // 构造技能固件源目录：<fixtureRoot>/<SKILL_ID>/skill.json + SKILL.md（installSkillsFromDirectory 的目录形态）
  fixtureRoot = await mkdtemp(join(tmpdir(), 'inkmind-skill-fixture-'))
  const skillDir = join(fixtureRoot, SKILL_ID)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify({
    id: SKILL_ID,
    name: SKILL_NAME,
    description: '仅供 E2E 测试的固件技能',
    version: '1.0.0',
  }, null, 2), 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), `# ${SKILL_NAME}\n\n执行端到端测试指令。\n`, 'utf-8')

  // mock 主进程目录选择器（smoke.spec 同款：保存原实现引用，finally 恢复防桩泄漏）
  await session.app.evaluate(({ dialog }, picked) => {
    ;(dialog as unknown as Record<string, unknown>).__originalShowOpenDialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picked] })
  }, fixtureRoot)

  try {
    await gotoPanel('技能管理')
    const panel = settings.locator('.skill-panel')
    await expect(panel.locator('.skill-toolbar-title')).toBeVisible({ timeout: 15_000 })

    // 安装：工具栏「从目录安装…」→ pickDirectory（已 mock）→ skill:install 复制进工作空间 skills/
    await panel.getByRole('button', { name: /从目录安装/ }).click()
    await expect(settings.locator('.n-message').filter({ hasText: '已安装 1 个技能' })).toBeVisible({ timeout: 15_000 })

    const item = panel.locator('.skill-list .skill-item').filter({ hasText: SKILL_ID })
    await expect(item).toBeVisible()
    await expect(item).toContainText(SKILL_NAME)

    // 磁盘为独立信息源：安装目标 = 工作空间 .inkmind/skills/<清单 id>/
    const installedDir = join(session.workspaceRoot, '.inkmind', 'skills', SKILL_ID)
    await expect.poll(() => existsSync(join(installedDir, 'skill.json'))).toBe(true)
    await expect.poll(() => readFile(join(installedDir, 'SKILL.md'), 'utf-8')).toContain(SKILL_NAME)

    // 卸载：popconfirm 确认后列表移除，工作空间 skills/ 目录同步删除
    await item.getByRole('button', { name: '卸载' }).click()
    await settings.locator('.n-popconfirm').getByRole('button', { name: '确认' }).click()
    await expect(settings.locator('.n-message').filter({ hasText: `已卸载「${SKILL_NAME}」` })).toBeVisible({ timeout: 15_000 })
    await expect(item).toHaveCount(0)
    expect(existsSync(installedDir), '卸载后工作空间技能目录应被删除').toBe(false)
  } finally {
    // 恢复原始对话框实现，避免桩泄漏到后续用例
    await session.app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      const original = d.__originalShowOpenDialog
      if (original) {
        dialog.showOpenDialog = original as typeof dialog.showOpenDialog
        delete d.__originalShowOpenDialog
      }
    })
  }
})

test('技能管理：无 skill.json 的通用技能包（SKILL.md + frontmatter）可安装、显示元数据并卸载', async () => {
  // 跨软件通用形态：目录内只有 SKILL.md，元数据由 frontmatter 提供（无 skill.json 清单）
  const portableId = 'e2e-portable-skill'
  const portableName = 'E2E 便携技能'
  const portableRoot = await mkdtemp(join(tmpdir(), 'inkmind-skill-portable-'))
  const skillDir = join(portableRoot, portableId)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), `---\nname: ${portableName}\ndescription: 无清单通用格式固件\n---\n\n便携技能指令正文。\n`, 'utf-8')

  await session.app.evaluate(({ dialog }, picked) => {
    ;(dialog as unknown as Record<string, unknown>).__originalShowOpenDialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picked] })
  }, portableRoot)

  try {
    await gotoPanel('技能管理')
    const panel = settings.locator('.skill-panel')
    await expect(panel.locator('.skill-toolbar-title')).toBeVisible({ timeout: 15_000 })

    await panel.getByRole('button', { name: /从目录安装/ }).click()
    await expect(settings.locator('.n-message').filter({ hasText: '已安装 1 个技能' })).toBeVisible({ timeout: 15_000 })

    // 列表项显示 frontmatter 元数据（name/description），证明无清单技能同权可用
    const item = panel.locator('.skill-list .skill-item').filter({ hasText: portableId })
    await expect(item).toBeVisible()
    await expect(item).toContainText(portableName)
    await expect(item).toContainText('无清单通用格式固件')

    // 磁盘为独立信息源：安装目录只有 SKILL.md（安装不合成清单文件）
    const installedDir = join(session.workspaceRoot, '.inkmind', 'skills', portableId)
    await expect.poll(() => existsSync(join(installedDir, 'SKILL.md'))).toBe(true)
    expect(existsSync(join(installedDir, 'skill.json')), '无清单技能安装后不应凭空生成 skill.json').toBe(false)

    // 卸载同权：popconfirm 确认后列表与磁盘同步移除
    await item.getByRole('button', { name: '卸载' }).click()
    await settings.locator('.n-popconfirm').getByRole('button', { name: '确认' }).click()
    await expect(settings.locator('.n-message').filter({ hasText: `已卸载「${portableName}」` })).toBeVisible({ timeout: 15_000 })
    await expect(item).toHaveCount(0)
    expect(existsSync(installedDir), '卸载后工作空间技能目录应被删除').toBe(false)
  } finally {
    await session.app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      const original = d.__originalShowOpenDialog
      if (original) {
        dialog.showOpenDialog = original as typeof dialog.showOpenDialog
        delete d.__originalShowOpenDialog
      }
    })
    await rm(portableRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})

// ==================== 代理配置面板：工具绑定 ====================

test('代理配置：工具绑定取消勾选并保存落盘 tool-bindings.json', async () => {
  await gotoPanel('代理配置')
  const panel = settings.locator('.agents-prompt-panel')
  // loadAll 完成后配置列表可见（加载中为骨架屏，失败为错误 alert）
  const agentItem = panel.locator('.agent-list-item').filter({ hasText: '世界观设计' })
  await expect(agentItem).toBeVisible({ timeout: 20_000 })

  // 编辑一律经「设置」弹窗：打开世界观代理的弹窗
  await agentItem.getByRole('button', { name: '设置' }).click()
  const modal = settings.locator('.agent-config-modal')
  await expect(modal).toBeVisible()

  // 委派工具族不再锁死：出厂未授予即未勾选，但逐项可勾（通用代理走全集豁免，无需在此授予）
  for (const tool of ['subagent', 'fork_subagent']) {
    await expect(modal.getByRole('checkbox', { name: new RegExp('^' + tool + '（') }))
      .not.toHaveClass(/n-checkbox--disabled/, { timeout: 10_000 })
  }
  // 系统命令工具的授权风险提示常驻（勾了等于让模型执行任意本机命令）
  await expect(modal.locator('.fixed-note').last()).toContainText('系统命令工具')

  // 取消勾选 write（可配置项）验证落盘链路仍通：按 accessible name 锚定完整标签，
  // chapter_write 同含子串不得被误选（文本过滤受内衬空白影响，角色定位已归一）
  const toolCheckbox = modal.getByRole('checkbox', { name: /^write（/ }).first()
  await expect(toolCheckbox).toHaveClass(/n-checkbox--checked/, { timeout: 10_000 })
  await toolCheckbox.click()
  await expect(toolCheckbox).not.toHaveClass(/n-checkbox--checked/)

  // 弹窗「保存配置」四步落盘（提示词/工具绑定/技能绑定/作用域），驱动 settings:tool-bindings:save
  await modal.getByRole('button', { name: '保存配置' }).click()
  await expect(settings.locator('.n-message').filter({ hasText: '代理配置已保存' })).toBeVisible({ timeout: 15_000 })
  await expect(modal).toBeHidden()

  // 磁盘为独立信息源：worldview 移除 write，委派族恒不在条目内
  const bindingsPath = join(session.workspaceRoot, '.inkmind', 'agents', 'tool-bindings.json')
  const bindings = await readJson<{ bindings: Record<string, string[]> }>(bindingsPath)
  expect(bindings.bindings['novel-worldview'], 'tool-bindings.json 应包含 novel-worldview 条目').toBeDefined()
  expect(bindings.bindings['novel-worldview']).not.toContain('write')
  expect(bindings.bindings['novel-worldview']).toEqual(expect.arrayContaining(['read']))
  expect(bindings.bindings['novel-worldview']).not.toEqual(expect.arrayContaining(['subagent', 'fork_subagent']))
})
