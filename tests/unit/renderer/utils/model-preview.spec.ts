/**
 * 会话前模型预览单测（src/renderer/utils/model-preview.ts）
 *
 * 覆盖：生效模型回填（含 contextWindow 可选两侧、thinkingLevel 档位回填）、无代理清空、
 * model 为 null 清空、世代守卫（迟到成功响应丢弃）、请求失败清空并留痕（迟到失败静默）。
 * node 环境以最小对象桩替换 globalThis.window.inkmind（agent-skills.spec 同款写法）。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { createModelPreview } from '@renderer/utils/model-preview'
import { C } from '@shared/app-config'
import type { AgentId, EffectiveModelResponse } from '@shared/types/agent'

type EffectiveModelFn = (req: { agentId: AgentId }) => Promise<EffectiveModelResponse>

interface AgentIpc {
  effectiveModel: Mock<EffectiveModelFn>
}

function installBridge(effectiveModel: Mock<EffectiveModelFn>): void {
  const agent: AgentIpc = { effectiveModel }
  globalThis.window = { inkmind: { agent } } as unknown as Window & typeof globalThis & { inkmind: { agent: AgentIpc } }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('createModelPreview', () => {
  let effectiveModel: Mock<EffectiveModelFn>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    effectiveModel = vi.fn() as Mock<EffectiveModelFn>
    installBridge(effectiveModel)
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    delete (globalThis as Record<string, unknown>).window
  })

  async function flush(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
  }

  it('生效模型回填：用量条预览形态（taskId 哨兵 + 供应商/模型映射）', async () => {
    const { modelPreview, refresh } = createModelPreview(() => 'novel-general')
    const response: EffectiveModelResponse = {
      model: { providerId: 'p-1', providerName: '供应商甲', modelId: 'deepseek-chat', contextWindow: 64000, thinkingLevel: 'high' },
    }
    effectiveModel.mockResolvedValue(response)
    refresh()
    await flush()
    expect(effectiveModel).toHaveBeenCalledWith({ agentId: 'novel-general' })
    expect(modelPreview.value).toEqual({
      taskId: C().paths.modelPreviewTaskId,
      provider: 'p-1',
      providerName: '供应商甲',
      model: 'deepseek-chat',
      contextWindow: 64000,
    })
  })

  it('生效思考档位回填：档位随预览更新，缺省时按 null 处理（界面回显「默认」）', async () => {
    const { effectiveThinkingLevel, refresh } = createModelPreview(() => 'novel-general')
    effectiveModel.mockResolvedValue({
      model: { providerId: 'p-1', providerName: '供应商甲', modelId: 'm', thinkingLevel: 'off' },
    })
    refresh()
    await flush()
    expect(effectiveThinkingLevel.value).toBe('off')
    // 主进程解不出档位（能力不可知/无关闭档）→ null，选择器回显「默认」
    effectiveModel.mockResolvedValue({ model: { providerId: 'p-1', providerName: '供应商甲', modelId: 'm' } })
    refresh()
    await flush()
    expect(effectiveThinkingLevel.value).toBeNull()
  })

  it('contextWindow 缺省：预览不挂该键', async () => {
    const { modelPreview, refresh } = createModelPreview(() => 'novel-general')
    effectiveModel.mockResolvedValue({ model: { providerId: 'p-1', providerName: '供应商甲', modelId: 'm' } })
    refresh()
    await flush()
    expect(modelPreview.value).toEqual({
      taskId: C().paths.modelPreviewTaskId,
      provider: 'p-1',
      providerName: '供应商甲',
      model: 'm',
    })
  })

  it('无代理：不发起查询并清空预览', async () => {
    const { modelPreview, effectiveThinkingLevel, refresh } = createModelPreview(() => null)
    refresh()
    await flush()
    expect(effectiveModel).not.toHaveBeenCalled()
    expect(modelPreview.value).toBeNull()
    expect(effectiveThinkingLevel.value).toBeNull()
  })

  it('代理未绑定模型（model 为 null）：预览清空', async () => {
    const { modelPreview, effectiveThinkingLevel, refresh } = createModelPreview(() => 'novel-general')
    effectiveModel.mockResolvedValue({ model: null })
    refresh()
    await flush()
    expect(modelPreview.value).toBeNull()
    expect(effectiveThinkingLevel.value).toBeNull()
  })

  it('世代守卫：快速切换后迟到的成功响应不得覆盖新目标预览', async () => {
    let current: AgentId | null = 'novel-general'
    const { modelPreview, refresh } = createModelPreview(() => current)
    const stale = deferred<EffectiveModelResponse>()
    effectiveModel.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({
      model: { providerId: 'p-2', providerName: '供应商乙', modelId: 'm-new' },
    })
    refresh()
    current = 'novel-worldview'
    refresh()
    await flush()
    stale.resolve({ model: { providerId: 'p-1', providerName: '供应商甲', modelId: 'm-old' } })
    await flush()
    expect(modelPreview.value?.model).toBe('m-new')
  })

  it('请求失败：清空预览并留痕 warn', async () => {
    const { modelPreview, refresh } = createModelPreview(() => 'novel-general')
    effectiveModel.mockRejectedValue(new Error('桥不可用'))
    refresh()
    await flush()
    expect(modelPreview.value).toBeNull()
    expect(warnSpy).toHaveBeenCalled()
  })

  it('世代守卫：迟到的失败响应静默丢弃，不清空新目标预览也不留痕', async () => {
    let current: AgentId | null = 'novel-general'
    const { modelPreview, refresh } = createModelPreview(() => current)
    const stale = deferred<EffectiveModelResponse>()
    effectiveModel.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({
      model: { providerId: 'p-2', providerName: '供应商乙', modelId: 'm-new' },
    })
    refresh()
    current = 'novel-worldview'
    refresh()
    await flush()
    warnSpy.mockClear()
    stale.reject(new Error('迟到失败'))
    await flush()
    expect(modelPreview.value?.model).toBe('m-new')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('临时覆盖：查询携带 modelId，预览回填覆盖模型', async () => {
    let override: string | null = 'p-9:m-override'
    const { modelPreview, effectiveThinkingLevel, refresh } = createModelPreview(() => 'novel-general', () => override)
    effectiveModel.mockResolvedValue({
      model: { providerId: 'p-9', providerName: '供应商壬', modelId: 'm-override', contextWindow: 32000, thinkingLevel: 'low' },
    })
    refresh()
    await flush()
    expect(effectiveModel).toHaveBeenCalledWith({ agentId: 'novel-general', modelId: 'p-9:m-override' })
    expect(modelPreview.value).toMatchObject({ provider: 'p-9', model: 'm-override' })
    // 覆盖模型同样回显它自己的生效档位（临时换模型不沿用上一个模型的档）
    expect(effectiveThinkingLevel.value).toBe('low')
    // 覆盖清除后回落生效绑定查询（不再携带 modelId）
    override = null
    effectiveModel.mockClear()
    effectiveModel.mockResolvedValue({ model: null })
    refresh()
    await flush()
    expect(effectiveModel).toHaveBeenCalledWith({ agentId: 'novel-general' })
    expect(modelPreview.value).toBeNull()
    expect(effectiveThinkingLevel.value).toBeNull()
  })
})
