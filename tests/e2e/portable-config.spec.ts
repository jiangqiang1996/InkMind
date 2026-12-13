/**
 * 可迁移配置 E2E 测试
 *
 * 覆盖:
 * - 设置页「代理配置」面板：读取/保存落盘工作空间全量真源文件（.inkmind/agent-presets.yml，含 general persona）
 * - 流水线面板「管理模板」：新增/删除模板全量重写 .inkmind/pipeline-templates.json（{ templates: [...] }，与出厂同构）
 * - 全量配置文件集中在 .inkmind/ 且不绑定用户环境（无绝对路径/用户目录），复制即迁移
 */
import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, navigateTo, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, readFileText, readJson } from './helpers/workspace'
import { factoryToolBindingsWith, readFactoryJson, type FactoryToolBindings } from './fixtures/factory-json'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
let session: ElectronSession
let workspace: Page

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

test.beforeAll(async () => {
  session = await launchElectronSession('portable-config')
  await createNovelViaUI(session.page, '配置迁移测试')
  const opened = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: '配置迁移测试' }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible()
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

/** 无用户环境绑定断言：同时覆盖原始路径与 JSON 转义形态（Windows 反斜杠路径在 JSON
 *  文本中为 `C:\\Users\\...` 双反斜杠形态，仅比原始形态会恒真通过），正则允许重复分隔符。 */
function expectNoUserPathLeak(text: string, label: string): void {
  expect(text, `${label} 泄漏原始工作空间路径`).not.toContain(session.workspaceRoot)
  const escapedRoot = JSON.stringify(session.workspaceRoot).slice(1, -1)
  if (escapedRoot !== session.workspaceRoot) {
    expect(text, `${label} 泄漏 JSON 转义形态的工作空间路径`).not.toContain(escapedRoot)
  }
  // 正则覆盖任意盘符与两种分隔符（{1,2} 兼容 JSON 转义后的双反斜杠形态）
  expect(text.toLowerCase(), `${label} 泄漏用户目录绝对路径`).not.toMatch(/[a-z]:[\\/]{1,2}users/)
}

/** 同文案 toast 消歧：Naive message 驻留约 3 秒且退场节点仍留在 DOM 里，
 *  串行用例内同文案 toast 连续出现时 locator 会命中多个节点触发 strict mode 违规。
 *  一律断言栈顶那枚（.last()）——新 toast 必定压在旧的上层，栈顶即本次动作的回执。 */
async function expectToast(page: Page, text: string): Promise<void> {
  await expect(page.locator('.n-message').filter({ hasText: text }).last()).toBeVisible({ timeout: 10_000 })
}

/** 打开流水线抽屉并经「编排视图 → 管理模板 → 新建模板」新增一个含单个任务区块的模板，
 *  返回模板管理器定位器。PT-002/PT-004 共用（原先两段近乎逐字重复，选择器收敛到一处）。
 *  选择器对齐现行区块树 UI：模板编辑器与流水线编辑器共用 BlockTreeEditor（添加任务 + 指令）。
 *  模板编辑器不设独立「保存模板」按钮，footer 即「取消 / 保存」。 */
async function createTemplateViaManager(name: string, instruction: string) {
  await workspace.locator('.topbar-btn[title="流水线"]').click()
  await expect(workspace.locator('.pipeline-drawer')).toBeVisible()
  await workspace.getByRole('button', { name: '管理模板' }).click()
  const manager = workspace.getByRole('dialog', { name: '流水线模板' })
  await expect(manager).toBeVisible()
  await manager.getByRole('button', { name: '新建模板' }).click()
  const editor = workspace.getByRole('dialog', { name: '模板编辑器' })
  await expect(editor).toBeVisible()
  await editor.locator('.template-editor-field').filter({ hasText: '名称' }).locator('input').fill(name)
  await editor.getByRole('button', { name: '添加任务' }).click()
  await editor.locator('.block-card[data-block-kind="task"]').first().locator('.block-field')
    .filter({ hasText: '指令' }).locator('textarea').fill(instruction)
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expectToast(workspace, '模板已保存')
  await expect(editor).toBeHidden({ timeout: 10_000 })
  return manager
}

test('PT-001: 设置页代理与提示词合并面板可编辑保存', async () => {
  await navigateTo(session.page, '#/settings')
  await session.page.locator('.settings-nav-item').filter({ hasText: '代理配置' }).click()
  const panel = session.page.locator('.agents-prompt-panel')
  await expect(panel).toBeVisible()

  // 页面只读：base 提示词与通用代理人设分别经各自弹窗编辑（弹窗「保存配置」落盘全部草稿）
  await panel.locator('.agent-list-item').filter({ hasText: '全局基础提示词' }).getByRole('button', { name: '设置' }).click()
  const configModal = session.page.locator('.agent-config-modal')
  await expect(configModal).toBeVisible()
  const baseInput = configModal.locator('#agents-base textarea')
  await expect(baseInput).toBeVisible()
  await expect(baseInput).not.toHaveValue('')
  await baseInput.fill('E2E 基础提示词')
  await configModal.getByRole('button', { name: '完成' }).click()
  await expect(configModal).toBeHidden()

  await panel.locator('.agent-list-item').filter({ hasText: '通用代理' }).getByRole('button', { name: '设置' }).click()
  await expect(configModal).toBeVisible()
  const generalInput = configModal.locator('#agent-prompt-general textarea')
  await expect(generalInput).toBeVisible()
  await generalInput.fill('E2E 通用代理人设')
  await configModal.getByRole('button', { name: '保存配置' }).click()
  await expectToast(session.page, '代理配置已保存')
  await expect(configModal).toBeHidden()

  // 落盘验证：保存入口全量重写工作空间真源 agent-presets.yml（基础条目与全部代理 persona 同文件落盘，不再产生差量文件）
  const presetsRaw = await readFileText(join(session.workspaceRoot, '.inkmind', 'agent-presets.yml'))
  expect(presetsRaw).toContain('E2E 基础提示词')
  expect(presetsRaw).toContain('E2E 通用代理人设')
})

test('PT-002: 流水线面板模板管理新增与删除并落盘', async () => {
  const manager = await createTemplateViaManager('E2E 自定义模板', '测试指令内容')
  await expect(manager.locator('.template-manager-item').filter({ hasText: 'E2E 自定义模板' })).toBeVisible()

  // 落盘验证：模板文件为全量真源 { templates: [...] }（与出厂同构），新增模板追加进列表；
  // 文件集中且可迁移（无绝对路径/用户目录）
  const templateFilePath = join(session.workspaceRoot, '.inkmind', 'pipeline-templates.json')
  const templateFile = await readJson<{ templates: Array<{ id: string; name: string }> }>(templateFilePath)
  expect(templateFile.templates.some(t => t.name === 'E2E 自定义模板')).toBe(true)
  const templateRaw = JSON.stringify(templateFile)
  expectNoUserPathLeak(templateRaw, 'pipeline-templates.json')

  // 删除用户模板：全量文件重写，文件仍在但不再含该模板（不再是「差量归零删除文件」语义）
  const item = manager.locator('.template-manager-item').filter({ hasText: 'E2E 自定义模板' })
  await item.getByRole('button', { name: '删除' }).click()
  await workspace.locator('.n-popconfirm').getByRole('button', { name: '确认' }).click()
  // 以「条目从管理器列表消失」为完成信号，再读盘：同文案 toast 驻留约 3 秒，
  // 连续两次删除时栈顶可能还是上一次的 toast，直读会抢在本次 IPC 落盘之前读到旧文件
  await expect(item).toHaveCount(0, { timeout: 15_000 })
  await expectToast(workspace, '已删除模板')
  expect(existsSync(templateFilePath)).toBe(true)
  const afterUserDelete = await readJson<{ templates: Array<{ id: string; name: string }> }>(templateFilePath)
  expect(afterUserDelete.templates.some(t => t.name === 'E2E 自定义模板')).toBe(false)

  // 删除出厂模板：种子进工作空间的出厂模板与用户模板同权（可自由删除），删除后全量文件不再含该 id。
  // 锚定名称前缀（卡片文本以名称开头）：「开篇三章」的描述里含「中短篇」字样，裸子串 '中短' 会同时命中两张卡
  const factoryItem = manager.locator('.template-manager-item').filter({ hasText: /^中短篇/ })
  await factoryItem.getByRole('button', { name: '删除' }).click()
  await workspace.locator('.n-popconfirm').getByRole('button', { name: '确认' }).click()
  await expect(factoryItem).toHaveCount(0, { timeout: 15_000 })
  await expectToast(workspace, '已删除模板')
  const afterFactoryDelete = await readJson<{ templates: Array<{ id: string }> }>(templateFilePath)
  expect(afterFactoryDelete.templates.some(t => t.id === 'template-mid-length')).toBe(false)

  // 关闭遗留的模板管理器/选择器弹窗，避免遮挡后续用例的工作区操作
  await workspace.keyboard.press('Escape')
  await workspace.keyboard.press('Escape')
  await workspace.getByRole('button', { name: '关闭流水线工坊' }).click()
  await expect(workspace.locator('.pipeline-drawer')).toBeHidden()
})

test('PT-003: 可迁移配置无用户环境绑定，凭据隔离到 local/ 且旧路径不存在', async () => {
  const inkmindDir = join(session.workspaceRoot, '.inkmind')
  // 新架构：工作空间 .inkmind/ 全量配置文件即可迁移单元（启动时出厂种子，保存入口全量重写）。
  // agent-presets.yml 已由 PT-001 定制保存产生；此处直写其余全量形状夹具
  //（等价于设置页保存入口的落盘结果：矩阵文件以出厂为基底覆盖目标条目，模板文件含用户定制模板）。
  const [factoryToolBindings, factoryBindings, factoryTemplates] = await Promise.all([
    readFactoryJson<FactoryToolBindings>('agents/tool-bindings.json'),
    readFactoryJson<{ bindings: Record<string, string[]> }>('agents/skill-bindings.json'),
    readFactoryJson<{ templates: unknown[] }>('pipeline-templates.json'),
  ])
  await Promise.all([
    writeFile(join(inkmindDir, 'agents', 'tool-bindings.json'), JSON.stringify({
      bindings: { ...factoryToolBindings.bindings, writer: ['read', 'write'] },
    }, null, 2), 'utf-8'),
    writeFile(join(inkmindDir, 'agents', 'skill-bindings.json'), JSON.stringify(factoryBindings, null, 2), 'utf-8'),
    // 全量模板文件（与出厂同构）：出厂模板 + 用户定制模板
    writeFile(join(inkmindDir, 'pipeline-templates.json'), JSON.stringify({
      templates: [
        ...factoryTemplates.templates,
        {
          id: 'e2e-portable-template',
          name: 'E2E 迁移模板',
          description: '配置迁移验证模板',
          blocks: [{ kind: 'task', id: 'e2e-portable-task', label: '迁移阶段', agentId: 'writer', instruction: '迁移指令', reads: [], checks: [] }],
        },
      ],
    }, null, 2), 'utf-8'),
  ])
  const portableFiles = ['agent-presets.yml', 'pipeline-templates.json', 'agents/tool-bindings.json', 'agents/skill-bindings.json']
  for (const name of portableFiles) {
    const filePath = join(inkmindDir, name)
    // 显式断言存在性使缺失时报错直指前置用例（PT-001/PT-002）或本用例夹具写入，而非难解的读取错误
    expect(existsSync(filePath), `前置文件缺失（${name} 依赖 PT-001/PT-002 或本用例夹具写入）: ${filePath}`).toBe(true)
    const raw = await readFileText(filePath)
    expectNoUserPathLeak(raw, name)
  }
  // 定制随行迁移：全量文件内容完整（复制 .inkmind/ 即迁移定制）
  const toolBindingsFile = await readJson<FactoryToolBindings>(join(inkmindDir, 'agents', 'tool-bindings.json'))
  expect(toolBindingsFile.bindings.writer).toEqual(['read', 'write'])
  const templateFile = await readJson<{ templates: Array<{ id: string; name: string }> }>(join(inkmindDir, 'pipeline-templates.json'))
  expect(templateFile.templates.some(t => t.name === 'E2E 迁移模板')).toBe(true)
  // 出厂四套模板随行迁移（出厂模板也是工作空间内容，复制 .inkmind/ 即带走）
  expect(templateFile.templates.map(t => t.id).sort()).toEqual(expect.arrayContaining(['template-long-form', 'template-mid-length', 'template-ultra-short']))

  // 创建带 API Key 的供应商：凭据必须落在 local/auth.json，旧路径 auth.json 不再出现
  await session.page.evaluate(async () => {
    // preload 注入的 window.inkmind API（编译器不可见，声明见 src/inkmind-api.d.ts）
    const inkmindApi = window as unknown as { inkmind: { settings: { providerSave: (data: unknown) => Promise<unknown> } } }
    await inkmindApi.inkmind.settings.providerSave({ name: '迁移测试供应商', baseUrl: 'https://api.example.com/v1', api: 'openai-completions', apiKey: 'sk-e2e-test-key' })
  })
  const authRaw = await readFileText(join(inkmindDir, 'local', 'auth.json'))
  const authMap = JSON.parse(authRaw) as Record<string, string>
  expect(Object.keys(authMap)).toHaveLength(1)
  expect(Object.keys(authMap)[0]).toMatch(/^provider-/)
  // 旧路径隔离断言与平台加密无关：必须先于 skip 执行，加密回退平台上该验证点不丢失
  expect(existsSync(join(inkmindDir, 'auth.json'))).toBe(false)
  // 加密存储依赖运行平台（Windows DPAPI）；无加密可用时实现按 ADR-017 回退 plain: 前缀明文
  // （回退路径由集成测试单独覆盖），此时跳过加密断言并附明确原因
  const encrypted = Object.values(authMap).every(v => !v.startsWith('plain:'))
  test.skip(!encrypted, '平台加密不可用（safeStorage 回退 plain:），跳过明文不落盘断言')
  expect(authRaw).not.toContain('sk-e2e-test-key')
})

test('PT-004: 带预设的设置页提供恢复默认并落盘内置预设', async () => {
  // 代理配置：修改基础提示词并保存，再恢复默认 → 工作空间真源文件被重种子回内置预设
  await navigateTo(session.page, '#/settings')
  await session.page.locator('.settings-nav-item').filter({ hasText: '代理配置' }).click()
  const panel = session.page.locator('.agents-prompt-panel')
  // 页面只读：基础提示词经其设置弹窗编辑后关闭，再走页底「保存全部配置」落盘
  await panel.locator('.agent-list-item').filter({ hasText: '全局基础提示词' }).getByRole('button', { name: '设置' }).click()
  const baseModal = session.page.locator('.agent-config-modal')
  await expect(baseModal).toBeVisible()
  await baseModal.locator('#agents-base textarea').fill('E2E 恢复默认前的自定义')
  await baseModal.getByRole('button', { name: '完成' }).click()
  await expect(baseModal).toBeHidden()
  await panel.getByRole('button', { name: '保存全部配置' }).click()
  await expectToast(session.page, '代理配置已保存')
  // 定制先落盘：保存入口全量重写工作空间真源 agent-presets.yml
  const presetsPath = join(session.workspaceRoot, '.inkmind', 'agent-presets.yml')
  // 全量套件串行长跑时磁盘回执可能晚于 IPC 成功帧：轮询到内容可见再断言，
  // 失败仍会在超时后暴露真实的「保存未落盘」，不吞问题
  await expect.poll(async () => readFileText(presetsPath)).toContain('E2E 恢复默认前的自定义')

  await panel.getByRole('button', { name: '恢复默认' }).click()
  await session.page.locator('.n-dialog').getByRole('button', { name: '恢复默认' }).click()
  await expectToast(session.page, '已恢复内置预设')
  await panel.getByRole('button', { name: '保存全部配置' }).click()
  await expectToast(session.page, '代理配置已保存')

  // 恢复默认 = 从出厂捆绑重种子：agent-presets.yml 内容回到出厂（全局基础含出厂原文「只完成用户当前请求」，定制被清除），
  // 工具绑定表回到出厂（writer 带 write）；恢复后「保存全部配置」以出厂等值全量落盘，真源文件保持出厂值
  await expect.poll(async () => readFileText(presetsPath)).toContain('只完成用户当前请求')
  const presetsRestored = await readFileText(presetsPath)
  expect(presetsRestored).toContain('只完成用户当前请求')
  expect(presetsRestored).not.toContain('E2E 恢复默认前的自定义')
  const restoredBindings = await readJson<FactoryToolBindings>(
    join(session.workspaceRoot, '.inkmind', 'agents', 'tool-bindings.json'),
  )
  // 出厂 writer 绑定逐字对账（恢复默认后工作空间副本与捆绑出厂等价）
  expect(restoredBindings.bindings.writer).toEqual((await readFactoryJson<FactoryToolBindings>('agents/tool-bindings.json')).bindings.writer)

  await workspace.keyboard.press('Escape')
  const manager = await createTemplateViaManager('E2E 恢复模板', '指令')

  await manager.getByRole('button', { name: '恢复出厂模板' }).click()
  await workspace.locator('[role="dialog"]').filter({ hasText: '恢复出厂模板' })
    .getByRole('button', { name: '覆盖恢复' }).click()
  await expectToast(workspace, '已恢复出厂流水线模板')
  await expect(manager.locator('.template-manager-item').filter({ hasText: 'E2E 恢复模板' })).toHaveCount(0)
  // 恢复内置模板 = 以出厂内容全量重写工作空间模板文件：文件仍在，内容为出厂全量模板列表
  //（PT-003 的迁移模板与本用例的「E2E 恢复模板」被清除，PT-002 删除的出厂模板恢复）
  const factoryTemplates = await readFactoryJson<{ templates: Array<{ id: string }> }>('pipeline-templates.json')
  const templatesAfterReset = await readJson<{ templates: Array<{ id: string }> }>(
    join(session.workspaceRoot, '.inkmind', 'pipeline-templates.json'),
  )
  expect(templatesAfterReset.templates.map(t => t.id)).toEqual(factoryTemplates.templates.map(t => t.id))

  // 选区快捷操作：恢复默认即落盘
  await navigateTo(session.page, '#/settings')
  await session.page.locator('.settings-nav-item').filter({ hasText: '选区快捷操作' }).click()
  const actionsPanel = session.page.locator('.actions-panel')
  await actionsPanel.getByRole('button', { name: '恢复默认' }).click()
  await session.page.locator('.n-dialog').getByRole('button', { name: '恢复默认' }).click()
  await expect(session.page.locator('.n-message').filter({ hasText: '已恢复默认快捷操作' })).toBeVisible({ timeout: 10_000 })
  const actionsRaw = await readFileText(join(session.workspaceRoot, '.inkmind', 'selection-actions.json'))
  expect(actionsRaw).toContain('润色')
})
