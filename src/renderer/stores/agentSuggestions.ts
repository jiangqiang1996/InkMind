// 代理空态快捷建议配置 store：空态按钮即"按代理快捷发送固定提示词"。
// 加载/保存经 settings IPC（.inkmind/agent-suggestions.json），供小说窗口右侧对话面板、
// 列表页全局助手、悬浮窗空态与设置面板消费。切换代理即切换展示集合（suggestionsFor 按代理取表，
// 内置与自定义代理同表同口径）。「load/reload/save」编排与版本守卫复用 stores/persisted-config
// 共享工厂（与 selectionActions 同源）。
import { computed } from 'vue'
import { defineStore } from 'pinia'
import type { AgentSuggestionConfig, AgentSuggestionsMap } from '@shared/agent-suggestions'
import { defaultAgentSuggestions, defaultAgentSuggestionsMap, normalizeAgentSuggestionsMap } from '@shared/agent-suggestions'
import { createPersistedConfig } from './persisted-config'

export const useAgentSuggestionsStore = defineStore('agentSuggestions', () => {
  const config = createPersistedConfig<AgentSuggestionsMap>({
    fallback: () => defaultAgentSuggestionsMap(),
    // 空值兜底：IPC 返回 undefined/结构不符时逐代理回退默认配置（防护在 shared 归一化函数内，此处直传）；
    // 不传 customAgentIds 过滤——键域裁剪在主进程读/写两侧已完成，渲染层原样透传
    normalize: payload => normalizeAgentSuggestionsMap(payload),
    read: async () => (await window.inkmind.settings.agentSuggestionsGet())?.suggestions,
    write: async next => (await window.inkmind.settings.agentSuggestionsSave({ suggestions: next }))?.suggestions,
  })

  /** 落盘整表：只读视图——写路径唯一入口是 save()（设置面板草稿基底经 copyMap 浅拷贝消费） */
  const suggestions = computed<Readonly<AgentSuggestionsMap>>(() => config.data.value)

  /** 指定代理的快捷建议（消费方按当前代理直接取用，切换代理即切换集合）。
   *  表内缺键时回退出厂种子（自定义代理在本次加载后才注册、加载失败降级默认表两种情形：
   *  恒给一组可编辑起点，避免空态按钮整排消失显得功能失效）。
   *  返回逐元素冻结的浅拷贝：仅冻结数组层时元素仍与落盘表共享引用，
   *  消费方原地改元素字段照样回渗——拷贝元素对象并逐个冻结才兑现「不回渗」承诺 */
  const suggestionsFor = (agentId: string | null): readonly AgentSuggestionConfig[] => {
    if (!agentId) return []
    const list = suggestions.value[agentId] ?? defaultAgentSuggestions(agentId)
    return Object.freeze(list.map(item => Object.freeze({ ...item })))
  }

  return {
    suggestions,
    loading: config.loading,
    loadedOnce: config.loadedOnce,
    saving: config.saving,
    // 可写真源：useOrderedDraftList.retryLoad/takeSaveError 需清除共享槽 error（契约保留）
    error: config.error,
    suggestionsFor,
    load: config.load,
    reload: config.reload,
    save: config.save,
  }
})
