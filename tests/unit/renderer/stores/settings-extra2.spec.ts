/**
 * settings store 覆盖率补充（批次 stores-major 独立成文：仓库多工具并发，避开共享 *-cov.spec.ts）
 *
 * 覆盖既有 settings.spec.ts / settings-extra.spec.ts / settings-cov.spec.ts 未触达的路径：
 * - 工具绑定矩阵 / 代理作用域矩阵 的加载与保存全流程（含 busy 守卫、陈旧响应丢弃、回执缺键降级）
 * - 绑定回滚 rollbackBindings（绑定与默认模型一并回滚，防并发窗口陈旧错配）
 * - saveModel 自动设默认失败单独留痕（不误报「添加模型失败」）
 * - updateModel 显式 undefined 字段清除（容量/compat/档位空输入回写即清除旧值）
 *  * - 技能面板：清单加载失败专属错误槽、卸载成功/失败、技能绑定保存失败
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useSettingsStore } from '@/renderer/stores/settings'
import { C } from '@/shared/app-config'
import type { AgentModelBinding, Model } from '@shared/types'
import type { ScopeMatrixRow } from '@shared/types/skills'
import type { ToolBindingAgentRow, ToolBindingsResponse } from '@shared/types/plan-features'

function makeBinding(overrides: Partial<AgentModelBinding> = {}): AgentModelBinding {
  return { agentId: C().agents.novelWriterId, agentName: C().agents.labels[C().agents.novelWriterId], modelId: 'p1:m1', ...overrides }
}

function makeScopeRow(overrides: Partial<ScopeMatrixRow> = {}): ScopeMatrixRow {
  return { agentId: C().agents.novelWriterId, agentName: C().agents.labels[C().agents.novelWriterId], scope: 'both', ...overrides }
}

function makeToolBindingRow(overrides: Partial<ToolBindingAgentRow> = {}): ToolBindingAgentRow {
  return {
    agentId: C().agents.novelWriterId,
    agentName: C().agents.labels[C().agents.novelWriterId],
    factoryBindings: ['read', 'write'],
    bindings: ['read', 'write'],
    allowedTools: ['read', 'write'],
    ...overrides,
  }
}

/** 工具绑定 get 响应夹具：两条内置代理行（通用代理与其余代理同表逐项维护） */
function makeToolBindingsResponse(overrides: Partial<ToolBindingsResponse> = {}): ToolBindingsResponse {
  return {
    tools: [{ name: 'read', label: '读取文件', group: 'files', description: '', mcp: false }],
    mcpServers: [],
    groups: { files: '文件读写' },
    bindingNote: '未勾选的工具对该代理完全不可见',
    bindingNoteShell: '系统命令工具可以让模型执行任意本机命令',
    agents: [
      makeToolBindingRow(),
      makeToolBindingRow({
        agentId: C().agents.novelGeneralId,
        agentName: C().agents.labels[C().agents.novelGeneralId],
        factoryBindings: ['read', 'write', 'subagent', 'fork_subagent', 'delegate_task'],
        bindings: ['read', 'write', 'subagent', 'fork_subagent', 'delegate_task'],
        allowedTools: ['read', 'write', 'subagent', 'fork_subagent', 'delegate_task'],
      }),
    ],
    ...overrides,
  }
}

/** window.inkmind 桩：全部 IPC 默认为「成功空响应」，用例内按需覆写 */
function setupWindowMock() {
  const api = {
    settings: {
      modelSave: vi.fn().mockResolvedValue(undefined),
      bindingGet: vi.fn().mockResolvedValue({ defaultModelId: null, bindings: [] }),
      bindingSave: vi.fn().mockResolvedValue(undefined),
      toolBindingsGet: vi.fn().mockResolvedValue(makeToolBindingsResponse()),
      toolBindingsSave: vi.fn().mockResolvedValue(undefined),
      scopesGet: vi.fn().mockResolvedValue({ rows: [] }),
      scopesSave: vi.fn().mockResolvedValue({ success: true }),
    },
    skills: {
      list: vi.fn().mockResolvedValue({ skills: [], bindings: {} }),
      uninstall: vi.fn().mockResolvedValue({ success: true }),
      bindingsSave: vi.fn().mockResolvedValue(undefined),
    },
  }
  vi.stubGlobal('window', { inkmind: api })
  return api
}

describe('settings store — 矩阵面板补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('工具绑定矩阵', () => {
    it('加载失败：state 置 error 并留痕共享错误槽', async () => {
      const api = setupWindowMock()
      api.settings.toolBindingsGet.mockRejectedValue(new Error('工具绑定读取失败'))
      const store = useSettingsStore()

      await store.loadToolBindings()

      expect(store.toolBindingsState).toBe('error')
      expect(store.error).toBe('工具绑定读取失败')
    })

    it('保存成功：按提交值深拷贝回写（调用方后续改动不入 store，未提交的代理行保持原值）', async () => {
      const api = setupWindowMock()
      const store = useSettingsStore()
      await store.loadToolBindings()
      const submitted = [{ agentId: C().agents.novelWriterId, bindings: ['read'] }]

      const ok = await store.saveToolBindings(submitted)

      expect(ok).toBe(true)
      expect(api.settings.toolBindingsSave).toHaveBeenCalledWith({ rows: submitted })
      expect(store.toolBindingAgents[0].bindings).toEqual(['read'])
      // 通用代理与其余内置代理同表逐项维护：未提交的代理行原样保留（绑定表是能力的唯一真源）
      expect(store.toolBindingAgents[1].agentId).toBe(C().agents.novelGeneralId)
      expect(store.toolBindingAgents[1].bindings).toContain('delegate_task')
      submitted[0].bindings.push('shell')
      expect(store.toolBindingAgents[0].bindings).toEqual(['read'])
    })

    it('保存失败：返回 false 并留痕共享错误槽，勾选态不回写', async () => {
      const api = setupWindowMock()
      api.settings.toolBindingsSave.mockRejectedValue(new Error('工具绑定写入失败'))
      const store = useSettingsStore()
      await store.loadToolBindings()

      expect(await store.saveToolBindings([{ agentId: C().agents.novelWriterId, bindings: [] }])).toBe(false)
      expect(store.error).toBe('工具绑定写入失败')
      expect(store.toolBindingAgents[0].bindings).toEqual(['read', 'write'])
    })
  })

  describe('代理作用域矩阵', () => {
    it('加载成功：行写入且 state 置 loaded', async () => {
      const api = setupWindowMock()
      const rows = [makeScopeRow({ scope: 'list' })]
      api.settings.scopesGet.mockResolvedValue({ rows })
      const store = useSettingsStore()

      await store.loadScopes()

      expect(store.scopeRows).toEqual(rows)
      expect(store.scopesState).toBe('loaded')
    })

    it('加载失败：state 置 error 并留痕共享错误槽', async () => {
      const api = setupWindowMock()
      api.settings.scopesGet.mockRejectedValue(new Error('作用域读取失败'))
      const store = useSettingsStore()

      await store.loadScopes()

      expect(store.scopesState).toBe('error')
      expect(store.error).toBe('作用域读取失败')
    })

    it('陈旧响应晚到：不覆盖后发起请求的结果', async () => {
      const api = setupWindowMock()
      const first = Promise.withResolvers<{ rows: ScopeMatrixRow[] }>()
      const freshRow = makeScopeRow({ scope: 'list' })
      api.settings.scopesGet
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ rows: [freshRow] })
      const store = useSettingsStore()

      const stale = store.loadScopes()
      await store.loadScopes()
      first.resolve({ rows: [makeScopeRow({ scope: 'novel' })] })
      await stale

      expect(store.scopeRows).toEqual([freshRow])
      expect(store.scopesState).toBe('loaded')
    })

    it('陈旧失败响应晚到：不覆盖后发起请求的已加载态与错误槽', async () => {
      const api = setupWindowMock()
      const first = Promise.withResolvers<{ rows: ScopeMatrixRow[] }>()
      const freshRow = makeScopeRow()
      api.settings.scopesGet
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ rows: [freshRow] })
      const store = useSettingsStore()

      const stale = store.loadScopes()
      await store.loadScopes()
      first.reject(new Error('旧请求超时'))
      await stale

      expect(store.scopeRows).toEqual([freshRow])
      expect(store.scopesState).toBe('loaded')
      expect(store.error).toBe('')
    })

    it('保存被在途保存占用：拒绝并提示重试，不发起 IPC', async () => {
      const api = setupWindowMock()
      const store = useSettingsStore()
      store.saving = true

      expect(await store.saveScopes([makeScopeRow()])).toBe(false)
      expect(store.error).toBe(C().settings.ui.saveBusy)
      expect(api.settings.scopesSave).not.toHaveBeenCalled()
    })

    it('保存成功：回执警示写入且行回写', async () => {
      const api = setupWindowMock()
      const warnings = [C().agents.scopeWarnings.noNovelAgent]
      api.settings.scopesSave.mockResolvedValue({ success: true, warnings })
      const rows = [makeScopeRow({ scope: 'list' })]
      const store = useSettingsStore()

      const ok = await store.saveScopes(rows)

      expect(ok).toBe(true)
      expect(store.scopeSaveWarnings).toEqual(warnings)
      expect(store.scopeRows).toEqual(rows)
    })

    it('保存成功但回执无警示：上次警示清空（不残留误导）', async () => {
      const api = setupWindowMock()
      api.settings.scopesSave.mockResolvedValueOnce({ success: true, warnings: [C().agents.scopeWarnings.noNovelAgent] })
      const store = useSettingsStore()
      await store.saveScopes([makeScopeRow()])
      expect(store.scopeSaveWarnings).not.toEqual([])

      api.settings.scopesSave.mockResolvedValueOnce({ success: true })
      await store.saveScopes([makeScopeRow()])

      expect(store.scopeSaveWarnings).toEqual([])
    })

    it('保存失败：返回 false 并留痕共享错误槽', async () => {
      const api = setupWindowMock()
      api.settings.scopesSave.mockRejectedValue(new Error('作用域写入失败'))
      const store = useSettingsStore()

      expect(await store.saveScopes([makeScopeRow()])).toBe(false)
      expect(store.error).toBe('作用域写入失败')
    })
  })

  describe('绑定回滚', () => {
    it('绑定与默认模型一并回滚：并发窗口内被改写的默认模型不残留', () => {
      setupWindowMock()
      const store = useSettingsStore()
      const snapshot = [makeBinding({ modelId: 'p1:old' })]
      store.agentBindings = [makeBinding({ modelId: 'p1:new' })]
      store.defaultModelId = 'p1:new'

      store.rollbackBindings(snapshot, 'p1:old')

      expect(store.agentBindings).toEqual(snapshot)
      expect(store.defaultModelId).toBe('p1:old')
    })
  })

  describe('模型编辑补充', () => {
    it('saveModel：自动设默认失败时单独留痕，不向上抛错（模型本体已保存）', async () => {
      const api = setupWindowMock()
      api.settings.bindingSave.mockRejectedValue(new Error('绑定写入失败'))
      const store = useSettingsStore()

      await store.saveModel({ providerId: 'p1', label: 'm1' })

      expect(store.models.map(model => model.id)).toContain('p1:m1')
      expect(store.error).toBe('绑定写入失败')
      expect(console.error).toHaveBeenCalledWith('设置默认模型失败:', expect.any(Error))
    })

    it('updateModel：显式 undefined 的容量/compat/档位/api 字段从落盘模型清除', async () => {
      const api = setupWindowMock()
      const original: Model = {
        id: 'p1:m1',
        providerId: 'p1',
        label: 'm1',
        contextWindow: 128000,
        maxTokens: 4096,
        compat: { stream: true },
        reasoningEfforts: { medium: 'medium' },
        api: 'chat',
      }
      const store = useSettingsStore()
      store.models = [original]

      await store.updateModel('p1:m1', {
        providerId: 'p1',
        label: 'm1',
        contextWindow: undefined,
        maxTokens: undefined,
        compat: undefined,
        reasoningEfforts: undefined,
        api: undefined,
      })

      // IPC 载荷形状由 store 落盘口径固定（modelSave 请求体），测试从 mock 调用参数读回
      const saved = api.settings.modelSave.mock.calls[0][0] as { models: Model[] }
      expect(saved.models[0]).not.toHaveProperty('contextWindow')
      expect(saved.models[0]).not.toHaveProperty('maxTokens')
      expect(saved.models[0]).not.toHaveProperty('compat')
      expect(saved.models[0]).not.toHaveProperty('reasoningEfforts')
      // 继承态不落盘 api 键（显式 undefined 即清除，与容量字段同口径）
      expect(saved.models[0]).not.toHaveProperty('api')
      expect(store.models[0]).not.toHaveProperty('contextWindow')
      expect(store.models[0]).not.toHaveProperty('api')
    })

    it('updateModel：键缺席的字段沿用原值（不误清未提交的高级字段）', async () => {
      const api = setupWindowMock()
      const original: Model = {
        id: 'p1:m1',
        providerId: 'p1',
        label: 'm1',
        contextWindow: 128000,
        compat: { stream: true },
        api: 'chat',
      }
      const store = useSettingsStore()
      store.models = [original]

      // 编辑对话框未暴露容量/协议字段：不传键即沿用磁盘原值
      await store.updateModel('p1:m1', { providerId: 'p1', label: 'm1 改名' })

      const saved = api.settings.modelSave.mock.calls[0][0] as { models: Model[] }
      expect(saved.models[0]).toMatchObject({
        label: 'm1 改名',
        contextWindow: 128000,
        compat: { stream: true },
        api: 'chat',
      })
      expect(saved.models[0]).not.toHaveProperty('maxTokens')
    })
  })

  describe('技能面板补充', () => {
    it('清单加载失败：state 置 error 且专属错误槽留痕（不串共享槽）', async () => {
      const api = setupWindowMock()
      api.skills.list.mockRejectedValue(new Error('技能清单读取失败'))
      const store = useSettingsStore()

      await store.loadSkills()

      expect(store.skillsState).toBe('error')
      expect(store.skillsError).toBe('技能清单读取失败')
      expect(store.error).toBe('')
    })

    it('卸载成功：刷新清单并返回成功回执', async () => {
      const api = setupWindowMock()
      api.skills.list.mockResolvedValue({ skills: [], bindings: {} })
      const store = useSettingsStore()

      const result = await store.uninstallSkillById('novel-outline')

      expect(result).toEqual({ ok: true, message: '已卸载「novel-outline」' })
      expect(api.skills.uninstall).toHaveBeenCalledWith({ skillId: 'novel-outline' })
      expect(api.skills.list).toHaveBeenCalled()
    })

    it('卸载失败：返回归一原因且不刷新清单', async () => {
      const api = setupWindowMock()
      api.skills.uninstall.mockRejectedValue(new Error('技能目录只读'))
      const store = useSettingsStore()

      expect(await store.uninstallSkillById('novel-outline')).toEqual({ ok: false, message: '技能目录只读' })
      expect(api.skills.list).not.toHaveBeenCalled()
    })

    it('技能绑定保存失败：返回 false 并留痕共享错误槽', async () => {
      const api = setupWindowMock()
      api.skills.bindingsSave.mockRejectedValue(new Error('绑定写入失败'))
      const store = useSettingsStore()

      expect(await store.saveSkillBindings({ [C().agents.novelWriterId]: ['novel-outline'] })).toBe(false)
      expect(store.error).toBe('绑定写入失败')
    })
  })
})
