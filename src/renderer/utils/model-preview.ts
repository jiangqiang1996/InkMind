// 会话前模型预览（chat store 与 floatingAssistant store 共用的单一实现）：
// 生效模型与请求装配同源（agent:effective-model → resolveModelReference），任务用量未到达时
// 作为用量条的数据源（占用恒 0）；任务事件到达后 contextUsage 非空即整体让位。
// 同一响应还携带该模型最终生效的思考档位（effectiveThinkingLevel）——档位选择器据此回显
// 「这个代理实际会发哪一档」，不再把未选档时的状态显示成「默认」。
import { ref, type Ref } from 'vue'
import type { ContextUsagePayload, EffectiveModelResponse } from '@shared/types/agent'
import { C } from '@shared/app-config'

/** 创建一份带世代守卫的模型预览状态。
 *  getAgentId 返回当前应预览的代理（无代理时返回 null，预览清空）；
 *  getOverrideModelId 返回当前会话的临时模型覆盖（未切换时返回 null/undefined，按生效绑定预览）；
 *  refresh() 每次调用递增世代——快速切换代理/标签时迟到响应不得覆盖新目标的预览；
 *  clear() 供解绑/切绑清空：同样递增世代使在途响应过期（直接置 null 会让迟到响应复活旧预览） */
export function createModelPreview(getAgentId: () => string | null, getOverrideModelId?: () => string | null | undefined): {
  modelPreview: Ref<ContextUsagePayload | null>
  /** 生效模型的思考档位（主进程与请求装配同真值表解出；null = 未解出/不注入，界面回显「默认」） */
  effectiveThinkingLevel: Ref<string | null>
  refresh: () => void
  clear: () => void
} {
  const modelPreview = ref<ContextUsagePayload | null>(null)
  const effectiveThinkingLevel = ref<string | null>(null)
  let generation = 0

  /** 清空预览并使在途响应过期（解绑/切换绑定）：唯一合法清空入口，禁止绕过世代守卫直接赋值 */
  function clear(): void {
    generation++
    modelPreview.value = null
    effectiveThinkingLevel.value = null
  }

  function refresh(): void {
    const agentId = getAgentId()
    const current = ++generation
    if (!agentId) { modelPreview.value = null; effectiveThinkingLevel.value = null; return }
    const overrideModelId = getOverrideModelId?.() ?? null
    let pending: Promise<EffectiveModelResponse>
    try {
      pending = window.inkmind.agent.effectiveModel({ agentId, ...(overrideModelId ? { modelId: overrideModelId } : {}) }) as Promise<EffectiveModelResponse>
    } catch (e: unknown) {
      if (current !== generation) return
      modelPreview.value = null
      effectiveThinkingLevel.value = null
      console.warn('[model-preview] 生效模型预览加载失败:', e)
      return
    }
    Promise.resolve(pending)
      .then((result: EffectiveModelResponse) => {
        if (current !== generation) return
        const info = result.model
        modelPreview.value = info
          ? {
            taskId: C().paths.modelPreviewTaskId,
            provider: info.providerId,
            providerName: info.providerName,
            model: info.modelId,
            ...(info.contextWindow !== undefined ? { contextWindow: info.contextWindow } : {}),
          }
          : null
        effectiveThinkingLevel.value = info?.thinkingLevel ?? null
      })
      .catch((e: unknown) => {
        if (current !== generation) return
        modelPreview.value = null
        effectiveThinkingLevel.value = null
        console.warn('[model-preview] 生效模型预览加载失败:', e)
      })
  }

  return { modelPreview, effectiveThinkingLevel, refresh, clear }
}
