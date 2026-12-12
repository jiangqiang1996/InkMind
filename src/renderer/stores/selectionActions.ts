// 选区 AI 快捷操作配置 store：按钮即"快捷发送固定提示词"。
// 加载/保存经 settings IPC（.inkmind/selection-actions.json），供选区工具栏、
// 编辑器右键菜单、设置面板三处消费。手动输入提示词的路径不经过此 store。
// 「load/reload/save」编排与版本守卫复用 stores/persisted-config 共享工厂（与 agentSuggestions 同源）。
import { computed } from 'vue'
import { defineStore } from 'pinia'
import type { SelectionActionConfig } from '@shared/selection-actions'
import { defaultSelectionActions, normalizeSelectionActions } from '@shared/selection-actions'
import { createPersistedConfig } from './persisted-config'

export const useSelectionActionsStore = defineStore('selectionActions', () => {
  const config = createPersistedConfig<SelectionActionConfig[]>({
    // 元素级拷贝：字段均为原始值，等价深拷贝，避免消费方原地修改污染模块级默认值
    fallback: () => defaultSelectionActions().map(a => ({ ...a })),
    // 空值兜底：IPC 返回 undefined/结构不符时回退默认配置（normalizeSelectionActions 对空数组同样回退默认）
    normalize: payload => normalizeSelectionActions(payload ?? []),
    read: async () => (await window.inkmind.settings.selectionActionsGet())?.actions,
    write: async next => (await window.inkmind.settings.selectionActionsSave({ actions: next }))?.actions,
  })

  /** 全部快捷操作（选区工具栏/悬浮窗等消费方直接使用）：只读视图——写路径唯一入口是 save() */
  const selectionActions = computed<readonly SelectionActionConfig[]>(() => config.data.value)
  /** 设置面板草稿基底（source/rebuild 均只读消费） */
  const actions = selectionActions

  return {
    actions,
    selectionActions,
    loading: config.loading,
    loadedOnce: config.loadedOnce,
    saving: config.saving,
    // 可写真源：useOrderedDraftList.retryLoad/takeSaveError 需清除共享槽 error（契约保留）
    error: config.error,
    load: config.load,
    reload: config.reload,
    save: config.save,
  }
})
