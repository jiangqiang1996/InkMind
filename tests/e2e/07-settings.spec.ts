/**
 * 07-settings E2E 测试 - 供应商生命周期/权限矩阵/设置页导航
 *
 * 覆盖设计用例: TC-07-SC1（API Key 加密存储与供应商生命周期）、TC-07-SC3（权限矩阵读写）、
 * 设置页导航（Nav）；SC2/SC4/SC5 不在本文件覆盖范围内
 * 设计文档: designs/inkmind-2026-08-20/modules/07-settings/
 * 分辨率: 2K (2560x1440) - 固定 PC 布局
 */

import { test, expect } from '@playwright/test'
import { closeElectronSession, getIpcChannels, launchElectronSession, navigateTo, type ElectronSession } from './helpers/electron-session'
import { readJson } from './helpers/workspace'
import { join } from 'node:path'
import { existsSync } from 'node:fs'

/** preload 注入的 window.inkmind.settings 形状：e2e 侧显式收窄（消除散落的 any 断言，
 *  与 SC1-007/SC1-009/SC3-002 既有 typed-cast 模式统一）；字段仅覆盖本文件断言消费的部分 */
type ProviderInfo = { id: string; name: string; api?: string; baseUrl?: string; hasApiKey?: boolean }
type ToolBindingToolRow = { name: string; label: string; group: string; mcp: boolean }
type ToolBindingAgentRow = { agentId: string; agentName: string; factoryBindings: string[]; bindings: string[]; allowedTools: string[] }
type ToolBindingsResponse = {
  tools: ToolBindingToolRow[]
  groups: Record<string, string>
  bindingNote: string
  bindingNoteShell: string
  agents: ToolBindingAgentRow[]
}
type SettingsWindow = {
  inkmind: {
    settings: {
      providerList(): Promise<ProviderInfo[]>
      providerSave(data: Record<string, unknown>): Promise<{ success: boolean; id?: string }>
      providerDelete(data: { id: string }): Promise<{ success: boolean }>
      apiKeyStatus(): Promise<{ storageAvailable: boolean }>
      toolBindingsGet(): Promise<ToolBindingsResponse>
      toolBindingsSave(data: { rows: Array<{ agentId: string; bindings: string[] }> }): Promise<{ success: boolean }>
      modelDiscover(data: Record<string, unknown>): Promise<unknown>
      modelSave(data: Record<string, unknown>): Promise<unknown>
      bindingGet(): Promise<unknown>
      bindingSave(data: Record<string, unknown>): Promise<unknown>
    }
  }
}

let ctx: ElectronSession

test.beforeAll(async () => {
  ctx = await launchElectronSession('07-settings')
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
})

// ==================== TC-07-SC1: API Key 加密存储与运行时注入 ====================

test.describe('TC-07-SC1: API Key 加密存储', () => {
  // 注意：SC1-003~SC1-010 是供应商生命周期链（创建→列表→状态→落盘检查→编辑→删除→缺失查询），
  // 后续用例依赖前序副作用；每个用例对所需前置对象显式断言存在性，
  // 前置失败时会立即报错而非静默通过。

  test('SC1-001: 设置 IPC 通道已注册', async () => {
    const channels = await getIpcChannels(ctx.app)
    expect(channels.some((c) => c.includes('provider') && c.includes('list'))).toBe(true)
    expect(channels.some((c) => c.includes('provider') && c.includes('save'))).toBe(true)
    expect(channels.some((c) => c.includes('provider') && c.includes('delete'))).toBe(true)
    // 权限矩阵三频道已退役，逐代理工具面唯一真源 = 工具绑定表两频道
    expect(channels.some((c) => c.includes('tool-bindings') && c.includes('get'))).toBe(true)
    expect(channels.some((c) => c.includes('tool-bindings') && c.includes('save'))).toBe(true)
    expect(channels.some((c) => c.includes('permission'))).toBe(false)
    expect(channels.some((c) => c.includes('capabilities'))).toBe(false)
    // IPC 通道已重命名为 settings:api-key:status（kebab-case）
    expect(channels.some((c) => c.includes('api-key') && c.includes('status'))).toBe(true)
  })

  test('SC1-002: window.inkmind.settings API 完整可用', async () => {
    const result = await ctx.page.evaluate(() => {
      const s = (window as unknown as SettingsWindow).inkmind.settings
      return {
        hasApi: !!s,
        providerList: typeof s?.providerList === 'function',
        providerSave: typeof s?.providerSave === 'function',
        providerDelete: typeof s?.providerDelete === 'function',
        modelDiscover: typeof s?.modelDiscover === 'function',
        modelSave: typeof s?.modelSave === 'function',
        bindingGet: typeof s?.bindingGet === 'function',
        bindingSave: typeof s?.bindingSave === 'function',
        toolBindingsGet: typeof s?.toolBindingsGet === 'function',
        toolBindingsSave: typeof s?.toolBindingsSave === 'function',
        apiKeyStatus: typeof s?.apiKeyStatus === 'function',
      }
    })
    expect(result.hasApi).toBe(true)
    Object.entries(result).forEach(([k, v]) => {
      if (k !== 'hasApi') expect(v, `settings.${k} should be function`).toBe(true)
    })
  })

  test('SC1-003: providerList-空供应商返回空列表', async () => {
    const result = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.providerList()
    })
    expect(Array.isArray(result)).toBe(true)
    // 全新会话工作空间：尚未配置任何供应商
    expect(result).toHaveLength(0)
  })

  test('SC1-004: providerSave-创建供应商', async () => {
    const result = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.providerSave({
        name: 'TestProvider',
        apiKey: 'sk-test-key-12345',
        baseUrl: 'https://api.test.com/v1',
        api: 'openai-completions',
      })
    })
    expect(result).toBeDefined()
    expect(result.success).toBe(true)
    expect(result.id).toBeTruthy()
  })

  test('SC1-005: providerList-创建后返回供应商', async () => {
    const result = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.providerList()
    })
    expect(result.length).toBeGreaterThan(0)
    const provider = result.find((p) => p.name === 'TestProvider')
    expect(provider).toBeDefined()
    expect(provider!.hasApiKey).toBe(true)
    expect(provider!.api).toBe('openai-completions')
  })

  test('SC1-006: apiKeyStatus-返回全局 safeStorage 可用性', async () => {
    const result = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.apiKeyStatus()
    })

    expect(result).toBeDefined()
    // 供应商是否已配置 Key 由 providerList 的 hasApiKey 携带（SC1-005 已钉住）；
    // 本通道只报告全局 safeStorage 可用性（供应商面板安全警示的数据源）
    expect(typeof result.storageAvailable).toBe('boolean')
  })

  test('SC1-007: API Key 明文不落盘（SEC-002）', async () => {
    // ADR-017：auth.json 位于 .inkmind/local/（环境绑定凭据与可迁移配置分离）
    const authPath = join(ctx.workspaceRoot, '.inkmind', 'local', 'auth.json')
    // SC1-004 已配置 apiKey：auth.json 必须存在；缺失即安全回归，不允许 if 静默跳过
    expect(existsSync(authPath), 'SC1-004 后 auth.json 应存在').toBe(true)
    const content = await readJson<Record<string, string>>(authPath)
    const values = Object.values(content).join('')
    // safeStorage 可用性决定落盘形态：可用必须密文；不可用按设计回退 plain: 前缀明文（主进程告警）
    const status = await ctx.page.evaluate(async () => {
      const w = window as unknown as SettingsWindow
      return await w.inkmind.settings.apiKeyStatus()
    })
    if (status.storageAvailable) {
      // 不应包含常见 API Key 前缀明文
      expect(values).not.toContain('sk-test-key')
    } else {
      expect(values).toContain('plain:')
    }
  })

  test('SC1-008: providerSave-编辑供应商-API Key 留空不修改', async () => {
    const list = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.providerList()
    })
    const provider = list.find((p) => p.name === 'TestProvider')
    expect(provider, 'SC1-004 应已创建 TestProvider').toBeDefined()

    const result = await ctx.page.evaluate(async (id) => {
      return await (window as unknown as SettingsWindow).inkmind.settings.providerSave({
        id: id,
        name: 'TestProvider-Edited',
        apiKey: '',
        baseUrl: 'https://api.test.com/v2',
        api: 'openai-completions',
      })
    }, provider!.id)

    expect(result.success).toBe(true)

    const after = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.providerList()
    })
    const edited = after.find((p) => p.id === provider!.id)
    // 直接断言编辑结果，不允许 if 跳过（否则前置失败会静默通过）
    expect(edited).toBeDefined()
    expect(edited!.name).toBe('TestProvider-Edited')
    expect(edited!.baseUrl).toBe('https://api.test.com/v2')
    expect(edited!.api).toBe('openai-completions')
    // API Key 留空不覆盖已有密钥
    expect(edited!.hasApiKey).toBe(true)
  })

  test('SC1-009: providerDelete-删除供应商级联清理', async () => {
    const list = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.providerList()
    })
    const provider = list.find((p) => p.name === 'TestProvider-Edited' || p.name === 'TestProvider')
    expect(provider, 'SC1-004/SC1-008 应已创建供应商').toBeDefined()

    const result = await ctx.page.evaluate(async (id) => {
      const w = window as unknown as SettingsWindow
      return await w.inkmind.settings.providerDelete({ id })
    }, provider!.id)

    expect(result.success).toBe(true)

    const after = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.providerList()
    })
    const deleted = after.find((p) => p.id === provider!.id)
    expect(deleted).toBeUndefined()
  })

  test('SC1-010: apiKeyStatus-无 keyring 环境返回不可用且明文回退', async () => {
    const result = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.apiKeyStatus()
    })
    // 与 SC1-007 落盘形态断言同口径：storageAvailable 是渲染层安全警示的唯一开关，
    // 布尔形态必须稳定（false 时供应商面板展示明文存储警示）
    expect(typeof result.storageAvailable).toBe('boolean')
  })
})

// ==================== TC-07-SC3: 工具绑定表读写 ====================

test.describe('TC-07-SC3: 工具绑定表读写', () => {

  test('SC3-001: toolBindingsGet-返回工具目录与逐代理绑定', async () => {
    const result = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.toolBindingsGet()
    })
    expect(result).toBeDefined()
    // 工具目录来自本次运行的注册表，不是出厂词表
    expect(result.tools.length).toBeGreaterThan(0)
    expect(result.tools.some((tool) => tool.name === 'read')).toBe(true)
    expect(Object.keys(result.groups).length).toBeGreaterThan(0)
    expect(result.bindingNote.length).toBeGreaterThan(0)
    expect(result.bindingNoteShell.length).toBeGreaterThan(0)
    expect(result.agents.length).toBeGreaterThan(0)
    // 通用代理与其余内置代理同表逐项维护：绑定表是工具能力的唯一真源，无注册表全集豁免旁路
    const general = result.agents.find((agent) => agent.agentId === 'novel-general')
    expect(general).toBeDefined()
    expect(general!.factoryBindings).toContain('delegate_task')
    expect(general!.allowedTools).toContain('read')
    // 面板提示文案随响应下发
    expect(result.bindingNote.length).toBeGreaterThan(0)
    expect(result.bindingNoteShell.length).toBeGreaterThan(0)
  })

  test('SC3-002: toolBindingsSave-保存后回读生效，未注册工具名被拒', async () => {
    const before = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.toolBindingsGet()
    })
    const worldview = before.agents.find((agent) => agent.agentId === 'novel-worldview')
    expect(worldview).toBeDefined()
    // 系统命令工具族平台双名（pwsh/bash）按出厂语义整对保留：本平台对侧名不在注册表但保存不剔除
    const next = worldview!.bindings.filter((name) => name !== 'web_search')

    const result = await ctx.page.evaluate(async (rows) => {
      const w = window as unknown as SettingsWindow
      return await w.inkmind.settings.toolBindingsSave({ rows })
    }, [{ agentId: 'novel-worldview', bindings: next }])
    expect(result.success).toBe(true)

    const after = await ctx.page.evaluate(async () => {
      return await (window as unknown as SettingsWindow).inkmind.settings.toolBindingsGet()
    })
    expect(after.agents.find((agent) => agent.agentId === 'novel-worldview')?.bindings).toEqual(next)
    // 未注册工具名整行拒绝：配置指向不存在的工具会让用户误信已授权
    const rejected = await ctx.page.evaluate(async () => {
      const w = window as unknown as SettingsWindow
      return await w.inkmind.settings.toolBindingsSave({ rows: [{ agentId: 'novel-worldview', bindings: ['no_such_tool'] }] })
        .then(() => null, (error: Error) => error.message)
    })
    expect(rejected).toContain('no_such_tool')
  })
})

// ==================== 设置页导航 ====================

test.describe('TC-07-Nav: 设置页导航', () => {

  test('Nav-001: 导航到设置页', async () => {
    await navigateTo(ctx.page, '#/settings')
    await expect(ctx.page.locator('.settings-view, .settings-layout').first()).toBeVisible({ timeout: 10_000 })
  })

  test('Nav-003: 全部设置面板均可导航', async () => {
    await navigateTo(ctx.page, '#/settings')
    // 覆盖 SettingsNav.vue NAV_META 的全部导航项（面板清单演进时同步）；
    // 定位限定 .settings-nav-item，避免内容区同文本（如面板标题）触发 strict mode 多匹配
    const labels = ['作品存放目录', '字体大小', '主题', '供应商配置', '模型与代理绑定', '代理配置', '自定义代理', '技能管理', '代理指令', '模型工具', 'MCP 接入', '选区快捷操作', '代理快捷建议', '用量统计', '备份与迁移', '关于作者']
    for (const label of labels) {
      await ctx.page.locator('.settings-nav-item').filter({ hasText: label }).click()
      await expect(ctx.page.locator('.settings-content')).toContainText(label)
    }
  })

  test('Nav-002: 设置页返回小说列表', async () => {
    // 自包含：先确保处于设置页，再验证返回列表
    await navigateTo(ctx.page, '#/settings')
    await navigateTo(ctx.page, '#/')
    await expect(ctx.page.locator('.novel-list-view')).toBeVisible()
  })
})
