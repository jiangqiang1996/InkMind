/**
 * 内置工具（降得快 humanize_text / 朱雀检测 detect_ai_text）与写作参数面板 e2e（离线；不触发云端调用）：
 *  T1 面板形态：模型工具页出现「内置工具」两个卡片（出厂缺省开启 + 未配置密钥态）且标注裸工具名，截图留档。
 *  T2 密钥往返：填写密钥保存 → 卡片转「已就绪」、加密落盘 auth.json（永不回传明文）、
 *     开关往返 → settings.yaml 意图段实时更新。
 *  T3 清除密钥：清除后回到「未配置密钥」，auth.json 条目被删除。
 *  T4 写作参数：独立区块回显默认区间 → 保存合法区间落 .inkmind/writing-params.json（结构化 JSON）→ 非法区间行内报错且不落盘。
 *  T5 workflow 编排工具：独立开关已退役——与普通工具同一把尺，在「代理配置 → 工具绑定」
 *     勾选后落盘 tool-bindings.json（勾选即用、未勾选即不可见）。
 *
 * 隔离：独立临时工作空间；不依赖模型、授权服务与网络。
 */
import { test, expect } from '@playwright/test'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { readFactoryJson } from './fixtures/factory-json'

test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)

let session: ElectronSession
let workspaceRoot = ''
let settingsYamlPath = ''
let authPath = ''
let writingJsonPath = ''
let builtinNamespace = ''
/** workflow 编排工具真名（供 T5 的绑定勾选断言） */
let workflowToolName = ''

interface BuiltinConstants {
  builtinTools: { settingsNamespace: string; keyRefPrefix: string; defaultEnabled: boolean }
  dsh: { workflow: { toolName: string } }
}

/** 读工作空间默认写作参数 JSON（缺失返回 undefined） */
async function readWritingJson(): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(writingJsonPath, 'utf-8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** 读 settings.yaml 某 namespace 段（缺失返回 undefined） */
async function readSection(namespace: string): Promise<Record<string, unknown> | undefined> {
  try {
    const doc = parseYaml(await readFile(settingsYamlPath, 'utf-8')) as Record<string, unknown> | null
    if (!doc || typeof doc !== 'object') return undefined
    const section = doc[namespace]
    return section && typeof section === 'object' ? (section as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** 打开（或复用）设置窗 */
async function openSettings(): Promise<ElectronSession['page']> {
  const existing = session.app.windows().find(w => w.url().includes('/settings'))
  if (existing) return existing
  const opened = session.app.waitForEvent('window')
  await session.page.bringToFront()
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  const settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 20_000 })
  return settings
}

test.beforeAll(async () => {
  const constants = await readFactoryJson<BuiltinConstants>('constants.json')
  builtinNamespace = constants.builtinTools.settingsNamespace
  workflowToolName = constants.dsh.workflow.toolName
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-builtin-tool-e2e-'))
  await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
  settingsYamlPath = join(workspaceRoot, '.inkmind', 'settings.yaml')
  writingJsonPath = join(workspaceRoot, '.inkmind', 'writing-params.json')
  authPath = join(workspaceRoot, '.inkmind', 'local', 'auth.json')
  session = await launchElectronSession('builtin-tool-panel', { workspaceRoot })
})

test.afterAll(async () => {
  if (session) await closeElectronSession(session)
  await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined)
})

test('T1 内置工具区两个卡片：出厂开启 + 未配置密钥 + 裸工具名', async () => {
  const settings = await openSettings()
  await settings.locator('[data-testid="settings-nav-model-tools"]').click()
  const zhuque = settings.locator('[data-testid="builtin-tool-zhuque"]')
  const jdk = settings.locator('[data-testid="builtin-tool-jiang_de_kuai"]')
  await expect(zhuque).toBeVisible({ timeout: 15_000 })
  await expect(jdk).toBeVisible()
  await expect(settings.locator('[data-testid="builtin-tool-switch-zhuque"]')).toHaveAttribute('aria-checked', 'true')
  await expect(zhuque).toContainText('未配置密钥')
  await expect(zhuque).toContainText('detect_ai_text')
  await expect(zhuque).not.toContainText('mcp__zhuque__detect')
  await expect(jdk).toContainText('humanize_text')
  await mkdir(e2eResultsRoot, { recursive: true })
  await settings.screenshot({ path: join(e2eResultsRoot, 'builtin-tool-panel.png') })
})

test('T2 保存密钥即就绪（加密落盘、不回传明文）；开关往返写意图段', async () => {
  const settings = await openSettings()
  const zhuque = settings.locator('[data-testid="builtin-tool-zhuque"]')
  const keyInput = zhuque.locator('[data-testid="builtin-tool-key-zhuque"] input')
  await keyInput.fill('sk-e2e-secret-key')
  await zhuque.locator('[data-testid="builtin-tool-key-save-zhuque"]').click()
  await expect(zhuque).toContainText('已就绪', { timeout: 15_000 })
  // 磁盘事实：加密条目存在且不含明文
  await expect.poll(async () => {
    if (!existsSync(authPath)) return null
    const auth = JSON.parse(await readFile(authPath, 'utf-8')) as Record<string, string>
    const entry = auth[Object.keys(auth).find(key => key.includes('zhuque')) ?? '']
    return entry ?? null
  }, { timeout: 15_000 }).not.toBeNull()
  const auth = JSON.parse(await readFile(authPath, 'utf-8')) as Record<string, string>
  const stored = Object.values(auth).join('')
  expect(stored).not.toContain('sk-e2e-secret-key')

  // 开关往返：关闭 → 意图段落盘；开启 → 回落
  await settings.locator('[data-testid="builtin-tool-switch-zhuque"]').click()
  await expect(settings.locator('[data-testid="builtin-tool-zhuque"]')).toContainText('已关闭', { timeout: 15_000 })
  await expect.poll(async () => (await readSection(builtinNamespace))?.enabled, { timeout: 15_000 }).toMatchObject({ zhuque: false })
  await settings.locator('[data-testid="builtin-tool-switch-zhuque"]').click()
  await expect.poll(async () => (await readSection(builtinNamespace))?.enabled, { timeout: 15_000 }).toMatchObject({ zhuque: true })
  await expect(settings.locator('[data-testid="builtin-tool-zhuque"]')).toContainText('已就绪')
})

test('T3 清除密钥回到未配置态，auth.json 条目删除', async () => {
  const settings = await openSettings()
  const zhuque = settings.locator('[data-testid="builtin-tool-zhuque"]')
  await zhuque.locator('[data-testid="builtin-tool-key-clear-zhuque"]').click()
  // 清除是不可恢复操作：先过二次确认（与同页删除供应商/模型同口径）
  await settings.getByRole('dialog').filter({ hasText: '清除密钥' }).getByRole('button', { name: '清除' }).click()
  await expect(zhuque).toContainText('未配置密钥', { timeout: 15_000 })
  await expect.poll(async () => {
    if (!existsSync(authPath)) return false
    const auth = JSON.parse(await readFile(authPath, 'utf-8')) as Record<string, string>
    return Object.keys(auth).some(key => key.includes('zhuque'))
  }, { timeout: 15_000 }).toBe(false)
})

test('T4 写作参数：独立区块回显、保存落结构化 JSON、非法区间保存时报错', async () => {
  const settings = await openSettings()
  await settings.locator('[data-testid="settings-nav-model-tools"]').click()
  const panel = settings.locator('[data-testid="writing-params-global"]')
  const min = panel.locator('[data-testid="writing-params-global-chapterWords-min"] input')
  const max = panel.locator('[data-testid="writing-params-global-chapterWords-max"] input')
  const save = panel.locator('[data-testid="writing-params-global-save"]')
  await expect(min).toBeVisible({ timeout: 15_000 })
  await expect(min).toHaveValue('2100')
  await expect(max).toHaveValue('2500')

  // 非法区间：修改后保存行内报错且不落盘（下限大于上限）
  await min.fill('2600')
  await min.blur()
  await save.click()
  await expect(panel.locator('[data-testid="writing-params-global-error"]')).toBeVisible()
  await expect(await readWritingJson()).toBeUndefined()

  // 合法区间：保存后写固定 JSON 文件（结构化区间，不写 settings.yaml 旧段）
  await min.fill('1800')
  await max.fill('2200')
  await max.blur()
  await save.click()
  await expect.poll(async () => {
    const json = await readWritingJson() as { params?: Record<string, { min?: number; max?: number }> } | undefined
    return json?.params?.['novel.chapterWords']
  }, { timeout: 15_000 }).toEqual({ min: 1800, max: 2200 })
  expect(existsSync(settingsYamlPath) ? parseYaml(await readFile(settingsYamlPath, 'utf-8')) : {}).not.toHaveProperty('inkmind-writing')

  // 复原默认（串行用例收尾，保持工作空间干净）
  await min.fill('2100')
  await max.fill('2500')
  await max.blur()
  await save.click()
  await expect.poll(async () => {
    const json = await readWritingJson() as { params?: Record<string, { min?: number; max?: number }> } | undefined
    return json?.params?.['novel.chapterWords']
  }, { timeout: 15_000 }).toBeUndefined()
  // 保持工作空间干净：显式值已全部清空，文件只记 schemaVersion + 空 params
  const restored = await readWritingJson()
  expect(restored === undefined || Object.keys((restored.params as Record<string, unknown> | undefined) ?? {}).length === 0).toBe(true)
})

// T5 workflow 编排工具与普通工具同一把尺：模型工具页不再有独立开关，
// 勾选面在「代理配置 → 工具绑定」，勾选后落盘 tool-bindings.json（绑定即用、未勾选即不可见）。
test('T5 workflow 编排工具：独立开关退役，经代理工具绑定勾选落盘', async () => {
  const settings = await openSettings()

  // 模型工具页不再出现 workflow 开关卡片
  await settings.locator('[data-testid="settings-nav-model-tools"]').click()
  await expect(settings.locator('.model-tools-panel')).toBeVisible({ timeout: 15_000 })
  await expect(settings.locator('[data-testid="workflow-tool-switch"]')).toHaveCount(0)
  await expect(settings.locator('[data-testid="workflow-tool-card"]')).toHaveCount(0)

  // 代理配置 → 小说设定代理 → 工具绑定勾选 workflow（出厂未预绑，勾选即得）
  await settings.locator('[data-testid="settings-nav-agents"]').click()
  const panel = settings.locator('.agents-prompt-panel')
  const agentItem = panel.locator('.agent-list-item').filter({ hasText: '小说设定' })
  await expect(agentItem).toBeVisible({ timeout: 20_000 })
  await agentItem.getByRole('button', { name: '设置' }).click()
  const modal = settings.locator('.agent-config-modal')
  await expect(modal).toBeVisible()
  // 角色定位（accessible name 已归一空白）：文本过滤会把 chapter_write 一类同含子串的项误判成目标
  const checkbox = modal.getByRole('checkbox', { name: new RegExp(`^${workflowToolName}（`) }).first()
  await expect(checkbox).toBeVisible({ timeout: 10_000 })
  await expect(checkbox).not.toHaveClass(/n-checkbox--disabled/)
  await expect(checkbox).not.toHaveClass(/n-checkbox--checked/)
  await checkbox.click()
  await modal.getByRole('button', { name: '保存配置' }).click()
  await expect(settings.locator('.n-message').filter({ hasText: '代理配置已保存' })).toBeVisible({ timeout: 15_000 })

  // 磁盘为独立信息源：workflow 落在该代理绑定清单
  const bindingsPath = join(workspaceRoot, '.inkmind', 'agents', 'tool-bindings.json')
  await expect.poll(async () => {
    const bindings = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    return bindings.bindings['novel-worldview']?.includes(workflowToolName) ?? false
  }, { timeout: 15_000 }).toBe(true)

  // 复原：再次取消勾选并保存，保持工作空间干净（串行用例收尾）
  await agentItem.getByRole('button', { name: '设置' }).click()
  await expect(modal).toBeVisible()
  await checkbox.click()
  await expect(checkbox).not.toHaveClass(/n-checkbox--checked/)
  await modal.getByRole('button', { name: '保存配置' }).click()
  // 取最后一个同文案 toast：上一条保存提示可能还没消失（两个同文案提示并存会撞 strict mode）
  await expect(settings.locator('.n-message').filter({ hasText: '代理配置已保存' }).last()).toBeVisible({ timeout: 15_000 })
})
