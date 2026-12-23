<template>
  <div class="suggestions-panel">
    <!-- 说明长句放正文槽：n-alert title 以标题字重渲染，长说明塞 title 会整段加粗、层级倒挂 -->
    <n-alert
      :title="AS_UI.alertTitle"
      type="info"
      :closable="false"
      show-icon
    >
      {{ AS_UI.alertBody }}
    </n-alert>

    <!-- 单行工具栏：代理选择与计数居左、操作按钮右对齐，窄屏换行兜底 -->
    <div class="suggestions-toolbar">
      <div class="agent-picker">
        <label class="field-label" for="agent-suggestions-agent">{{ AS_UI.agentField }}</label>
        <n-select
          id="agent-suggestions-agent"
          v-model:value="activeAgent"
          :options="agentOptions"
          size="small"
          :disabled="store.loading || store.saving"
          class="agent-select"
        />
      </div>
      <span class="actions-count">{{ countSummary }}</span>
      <div class="actions-toolbar-btns">
        <!-- 加载失败时 store 内存已降级为内置默认表：任何保存都会把默认表落盘覆盖磁盘上未读到的各代理自定义建议，
             故错误态禁用全部写操作，仅保留下方错误 alert 与重试入口 -->
        <n-button size="small" :disabled="!dirty || store.saving || Boolean(store.error)" :loading="store.saving" type="primary" @click="handleSave">{{ AS_UI.save }}</n-button>
        <n-button size="small" quaternary :disabled="store.saving || store.loading || Boolean(store.error)" @click="resetActiveToDefaults">{{ AS_UI.restoreDefaults }}</n-button>
        <n-button size="small" :disabled="activeDraft.length >= AGENT_SUGGESTIONS_LIMIT || store.loading || store.saving || Boolean(store.error)" @click="handleAdd">{{ AS_UI.addItem }}</n-button>
      </div>
    </div>

    <!-- 保存失败常驻提示：toast 会自动消失，失败状态保留到下次保存结算为止；
         不替换下方可编辑列表（对齐 useOrderedDraftList.takeSaveError 的设计），重试即重跑保存校验与提交 -->
    <n-alert v-if="saveError" :title="saveError" type="error" show-icon :closable="false">
      <template #default>
        <n-button size="small" :disabled="Boolean(store.error)" :loading="store.saving" @click="handleSave">{{ AS_UI.retrySave }}</n-button>
      </template>
    </n-alert>

    <div v-if="store.loading" class="actions-loading"><n-skeleton text :repeat="3" /></div>
    <div v-else-if="store.error" class="actions-error">
      <n-alert :title="store.error || AS_UI.loadFailed" type="error" show-icon />
      <n-button size="small" @click="handleRetryLoad">{{ AS_UI.retry }}</n-button>
    </div>
    <div v-else class="actions-list">
      <!-- 草稿被删空时列表区只剩计数一片空白：前置引导对齐选区面板空态口径 -->
      <p v-if="activeDraft.length === 0" class="actions-empty-guide">{{ AS_UI.emptyGuide }}</p>
      <div v-for="(item, index) in activeDraft" :key="item.id" class="action-item">
        <div class="action-order">
          <button
            type="button"
            class="order-btn"
            :disabled="index === 0 || store.saving"
            :aria-label="AS_UI.moveUp"
            :title="AS_UI.moveUp"
            @click="moveUp(index)"
          >↑</button>
          <button
            type="button"
            class="order-btn"
            :disabled="index === activeDraft.length - 1 || store.saving"
            :aria-label="AS_UI.moveDown"
            :title="AS_UI.moveDown"
            @click="moveDown(index)"
          >↓</button>
        </div>
        <div class="action-input">
          <n-input
            v-model:value="item.text"
            type="textarea"
            size="small"
            :autosize="{ minRows: 1, maxRows: 4 }"
            :maxlength="AGENT_SUGGESTION_TEXT_LIMIT"
            :status="item.text.trim() ? undefined : 'error'"
            show-count
            :disabled="store.saving"
            :placeholder="AS_UI.textPlaceholder"
          />
          <div v-if="!item.text.trim()" class="ink-field-error">{{ AS_UI.emptyText }}</div>
        </div>
        <!-- 保存在途期锁住整块草稿：store.save 结算时按新 suggestions 重建草稿，窗口内编辑会被静默清空 -->
        <n-popconfirm @positive-click="handleRemove(index)" :disabled="store.saving">
          <template #trigger>
            <n-button size="small" quaternary type="error" :disabled="store.saving" :aria-label="AS_UI.remove">{{ AS_UI.remove }}</n-button>
          </template>
          {{ fill(AS_UI.removeConfirm, '{label}', item.text.trim() || AS_UI.unnamed) }}
        </n-popconfirm>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import type { AgentId } from '@shared/types/agent'
import { agentLabels } from '@shared/types/agent'
import type { AgentSuggestionConfig, AgentSuggestionsMap } from '@shared/agent-suggestions'
import { replacePlaceholder } from '@shared/text-template'
import {
  defaultAgentSuggestions,
  normalizeAgentSuggestionsMap,
} from '@shared/agent-suggestions'
import { useAgentSuggestionsStore } from '../../stores/agentSuggestions'
import { useCustomAgentsStore } from '../../stores/custom-agents'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { useOrderedDraftList } from './useOrderedDraftList'
import { C } from '@shared/app-config'

/** 建议数量/文案上限（取值真源 defaults/constants.json limits 段；模板绑定名保持不变） */
const AGENT_SUGGESTIONS_LIMIT = C().limits.agentSuggestionsLimit
const AGENT_SUGGESTION_TEXT_LIMIT = C().limits.agentSuggestionTextLimit
/** 面板文案（取值真源 defaults/constants.json agentSuggestions.ui；键位对齐 selectionActions.ui） */
const AS_UI = C().agentSuggestions.ui

const store = useAgentSuggestionsStore()
const customAgents = useCustomAgentsStore()
const message = useMessage()
const { confirm } = useConfirmDialog()

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder

/** 保存失败的常驻错误（组件本地态：agentSuggestions store 由对话面板/悬浮窗共用，不加面板专属字段）；
 *  下次保存开始时清除，成功保持为空，失败刷新文案 */
const saveError = ref<string | null>(null)

/** 代理选项 = 内置代理（agentLabels 键集）+ 已注册自定义代理：空态建议按代理取表，
 *  自定义代理的表同样可编辑（键域与 shared AgentSuggestionsMap 一致，均为代理 id 字符串） */
const builtinLabelMap = agentLabels()
const agentOptions = computed<{ label: string; value: string }[]>(() => [
  ...(Object.keys(builtinLabelMap) as AgentId[]).map(id => ({ label: builtinLabelMap[id], value: id })),
  ...customAgents.agents.map(agent => ({ label: agent.name, value: agent.id })),
])
/** 代理 id → 展示名（自定义代理取注册表名称；内置取 agents.labels） */
function agentLabel(agentId: string): string {
  if (agentId in builtinLabelMap) return builtinLabelMap[agentId as AgentId]
  return customAgents.agents.find(agent => agent.id === agentId)?.name ?? agentId
}
const activeAgent = ref<string>(C().agents.novelGeneralId)

/** 编辑草稿：整表本地编辑（切代理不丢其他代理的未保存修改），点保存一次性提交；
 *  dirty 同步/重建/上下移/重试/保存失败消费样板经 useOrderedDraftList（与 SelectionActionsPanel 共用），
 *  列表适配器把「当前代理的子列表」映射到整表草稿。
 *  列表项是 draft 内的活对象（模板 v-model 就地改 text），故此处只做纯查表不回退种子——
 *  种子由主进程按注册表补进表里（挂载重载 + customAgents 广播），回退副本会让编辑落空 */
const draft = ref<AgentSuggestionsMap>(normalizeAgentSuggestionsMap(undefined))
const activeDraft = computed<AgentSuggestionConfig[]>(() => draft.value[activeAgent.value] ?? [])
const {
  dirty, resetDraft, retryLoad: handleRetryLoad,
  moveUp, moveDown, removeAt: handleRemove,
  takeSaveError, newItemId
} = useOrderedDraftList<AgentSuggestionsMap, AgentSuggestionConfig>({
  panel: 'agent-suggestions',
  store,
  draft,
  source: () => store.suggestions,
  rebuild: () => copyMap(store.suggestions),
  getList: () => activeDraft.value,
  setList: list => { draft.value = { ...draft.value, [activeAgent.value]: list } }
})

/** 计数摘要：{count}/{max} 经 fill 替换（声明先于消费闭包引用，口径同 SelectionActionsPanel.countSummary） */
const countSummary = computed(() =>
  fill(fill(AS_UI.countSummary, '{count}', String(activeDraft.value.length)), '{max}', String(AGENT_SUGGESTIONS_LIMIT)))

// useOrderedDraftList 的 source watcher 在 store.suggestions 变更后整表重建草稿（共享 composable 机制，
// 本面板不改）：单代理「恢复默认」落盘前把其他代理与已落盘值不同的草稿差异记录于此，
// 重建后由下方 watcher 合并回，保留其他代理的本地未保存编辑（本 watcher 创建于 composable 之后，
// pre-flush 按创建序执行，合并必发生在整表重建之后）。
// 合并不清除 pending 记录：save await 窗口期若发生并发 load（跨窗口配置变更广播触发 reload），
// load 引发的重建会先消费一次合并，随后 save 落盘引发的整表重建仍需再次合并——pending 由
// resetActiveToDefaults 在 save 结算后清除（save 触发的 watcher flush 先于 await 恢复执行）
let pendingOtherDraft: Partial<AgentSuggestionsMap> | null = null
watch(() => store.suggestions, () => {
  if (!pendingOtherDraft) return
  const pending = pendingOtherDraft
  const merged: AgentSuggestionsMap = { ...draft.value }
  for (const id of Object.keys(pending)) {
    const list = pending[id]
    if (list) merged[id] = list
  }
  draft.value = merged
})

function copyMap(source: AgentSuggestionsMap): AgentSuggestionsMap {
  const result: AgentSuggestionsMap = {}
  for (const key of Object.keys(source)) result[key] = source[key].map(item => ({ ...item }))
  return result
}

function handleAdd() {
  // 「新增快捷建议」按钮 :disabled="activeDraft.length >= 上限" 原生阻断超限点击，无需重复守卫
  draft.value = {
    ...draft.value,
    [activeAgent.value]: [...activeDraft.value, {
      id: newItemId(),
      text: AS_UI.newItemText,
    }],
  }
}

async function resetActiveToDefaults() {
  const agentId = activeAgent.value
  const confirmed = await confirm({
    title: AS_UI.restoreConfirmTitle,
    content: fill(AS_UI.restoreConfirmContent, '{agent}', agentLabel(agentId)),
    positiveText: AS_UI.restoreDefaults,
    negativeText: AS_UI.cancel,
  })
  if (!confirmed) return
  // 基底用已落盘值（store.suggestions）而非 draft：避免本次单代理落盘把其他代理的未保存编辑
  // 静默提交，也避免空文案在编条目被归一化丢弃造成「所见非所存」
  const next = copyMap(store.suggestions)
  next[agentId] = defaultAgentSuggestions(agentId)
  // 其他代理与已落盘值不同的本地编辑记为待合并：save 成功后 source watcher 整表重建草稿
  //（useOrderedDraftList 机制限制），随后上方合并 watcher 把这些编辑写回草稿保持未保存态
  const pending: Partial<AgentSuggestionsMap> = {}
  for (const id of Object.keys(draft.value)) {
    if (id === agentId) continue
    const draftList = draft.value[id]
    if (JSON.stringify(draftList) !== JSON.stringify(store.suggestions[id] ?? [])) {
      pending[id] = draftList.map(item => ({ ...item }))
    }
  }
  pendingOtherDraft = Object.keys(pending).length ? pending : null
  saveError.value = null
  const ok = await store.save(normalizeAgentSuggestionsMap(next))
  if (ok) {
    message.success(AS_UI.restoredOk)
    // save 落盘引发的重建 + 合并已在 await 恢复前的 watcher flush 中完成，此刻清除待合并记录，
    // 防止陈旧差异被后续无关的 suggestions 变更误合并
    pendingOtherDraft = null
  } else {
    // 保存失败时 store.suggestions 未变、watcher 不触发：清除待合并记录防止陈旧差异在后续重建时误写回
    pendingOtherDraft = null
    saveError.value = takeSaveError(AS_UI.restoreFailed)
    message.error(saveError.value)
  }
}

async function handleSave() {
  // 「空列表 ⇒ 回退默认」是 normalizeAgentSuggestions 的系统级不变式（主进程保存端同口径）：
  // 放行空列表会在「保存成功」提示后把该代理静默重建为默认项，无声推翻用户清空意图；前置拦截并明示下限
  const emptyAgents = Object.keys(draft.value).filter(id => (draft.value[id] ?? []).length === 0)
  if (emptyAgents.length > 0) {
    message.error(fill(AS_UI.minOneItem, '{agents}', emptyAgents.map(id => fill(AS_UI.agentQuoteTemplate, '{agent}', agentLabel(id))).join(AS_UI.agentListSeparator)))
    return
  }
  // 本地校验：文案非空且不超过截断上限（真源 C().limits.agentSuggestionTextLimit，与 shared normalize/main 同口径）；
  // 超长条目不拦截会被主进程静默截断，出现「保存成功但内容与所见不同」。收集全部非法项一次性报出，避免多条违规时多轮往返
  const allItems = Object.values(draft.value).flat()
  const invalidCount = allItems.filter(item => !item.text.trim()).length
  if (invalidCount > 0) {
    message.error(fill(AS_UI.emptyTexts, '{count}', String(invalidCount)))
    return
  }
  const overLimitCount = allItems.filter(item => item.text.length > AGENT_SUGGESTION_TEXT_LIMIT).length
  if (overLimitCount > 0) {
    message.error(fill(fill(AS_UI.textsOverLimit, '{count}', String(overLimitCount)), '{max}', String(AGENT_SUGGESTION_TEXT_LIMIT)))
    return
  }
  // 归一化去重/截断交给主进程；本地先经 shared 归一保证 id 去重口径一致
  saveError.value = null
  const ok = await store.save(normalizeAgentSuggestionsMap(draft.value))
  if (ok) {
    message.success(AS_UI.savedOk)
    resetDraft()
  } else {
    saveError.value = takeSaveError(AS_UI.saveFailed)
    message.error(saveError.value)
  }
}

// 自定义代理清单（代理下拉的第二段选项）+ 建议表键域同步：注册表可能在本面板上次打开之后才长出新代理，
// 主进程按注册表补种子，故清单里出现表内缺键的代理时重载一次建议表（缺键才重载：注册表干净时不做
// 无谓的整表重建，避免重载回填的重建落在用户正在编辑的草稿上）。
// 面板进入必经设置窗口导航守卫（dirty 确认），draft 必为干净态。
let unsubscribeConfigChanged: (() => void) | undefined
/** 草稿有未保存编辑时被推迟的建议表重载（见 syncCustomAgentsAndTable） */
let pendingTableReload = false
/** 加载注册表并在表内缺键时重载建议表（新注册的代理即拿到可编辑的出厂种子）。
 *  草稿有未保存编辑时推迟重载：source watcher 会整表重建草稿，正在编辑的内容将丢失；
 *  保存/恢复默认让草稿转净后由下方 watcher 补跑。 */
async function syncCustomAgentsAndTable(): Promise<void> {
  await customAgents.load()
  if (!customAgents.agents.some(agent => !(agent.id in store.suggestions))) {
    pendingTableReload = false
    return
  }
  if (dirty.value) {
    pendingTableReload = true
    return
  }
  pendingTableReload = false
  void store.reload()
}
watch(dirty, value => {
  if (!value && pendingTableReload) void syncCustomAgentsAndTable()
})
onMounted(() => {
  void syncCustomAgentsAndTable()
  unsubscribeConfigChanged = window.inkmind.settings.onRendererConfigChanged(payload => {
    if (payload.kind === 'customAgents') void syncCustomAgentsAndTable()
  })
})
onUnmounted(() => {
  unsubscribeConfigChanged?.()
})
</script>

<style scoped>
.suggestions-panel { display: flex; flex-direction: column; gap: var(--ink-sp-3); }
/* 单行工具栏：代理选择、计数、操作按钮同排，按钮经 margin-left:auto 右对齐 */
.suggestions-toolbar { display: flex; align-items: center; gap: var(--ink-sp-2); flex-wrap: wrap; }
.agent-picker { display: flex; align-items: center; gap: var(--ink-sp-2); }
.agent-select { width: 220px; }
.actions-count { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.actions-toolbar-btns { display: flex; align-items: center; gap: var(--ink-sp-2); margin-left: auto; }
.actions-list { display: flex; flex-direction: column; gap: var(--ink-sp-2); }
.action-item {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
}
/* 卡片整体不可点击（仅内部控件可交互）：不设 hover 反馈（悬停态只属于可交互元素） */
/* 单字段卡片：排序簇横排与输入框同高，消除竖排在行内留下的空白带；选区面板双字段卡片保持竖排 */
.action-order { display: flex; flex: 0 0 auto; gap: var(--ink-sp-0); }
/* 排序钮 28px 见方：与 SelectionActionsPanel 同档（可点击目标舒适下限） */
.order-btn {
  display: grid;
  width: 28px;
  height: 28px;
  place-items: center;
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-base);
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out), color var(--ink-duration-fast) var(--ink-ease-out);
}
.order-btn:hover:not(:disabled) { border-color: var(--ink-accent); color: var(--ink-accent); }
.order-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.action-input { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: var(--ink-sp-1); }
.field-label { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); font-weight: 600; }
.actions-empty-guide { margin: 0; padding: var(--ink-sp-4); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); text-align: center; }
.actions-loading { padding: var(--ink-sp-4); }
.actions-error { padding: var(--ink-sp-4); display: grid; gap: var(--ink-sp-2); }
</style>
