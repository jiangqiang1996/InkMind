<template>
  <div class="actions-panel">
    <!-- 说明长句放正文槽：n-alert title 以标题字重渲染，长说明塞 title 会整段加粗、层级倒挂 -->
    <n-alert
      :title="SA_UI.alertTitle"
      type="info"
      :closable="false"
      show-icon
    >
      {{ SA_UI.alertBody }}
    </n-alert>

    <!-- 工作空间未就绪：配置存放于工作空间 .inkmind/ 下，未初始化时读写必失败。
         整片禁用编辑改为空态说明块（n-empty），明示原因与出路，替代无说明的死按钮墙 -->
    <div v-if="workspaceNotReady" class="actions-error">
      <n-empty :description="SA_UI.notReadyDescription" />
      <n-button size="small" @click="handleRetryLoad">{{ SA_UI.retry }}</n-button>
    </div>
    <template v-else>
      <div class="actions-toolbar">
        <span class="actions-count">{{ countSummary }}</span>
        <div class="actions-toolbar-btns">
          <!-- 加载失败时 store 内存已降级为默认表：任何保存都会把默认表落盘覆盖磁盘上未读到的用户配置，
               故错误态禁用全部写操作，仅保留下方错误 alert 与重试入口 -->
          <n-button size="small" :disabled="!dirty || store.saving || Boolean(store.error)" :loading="store.saving" type="primary" @click="handleSave">{{ SA_UI.save }}</n-button>
          <n-button size="small" quaternary :disabled="store.saving || store.loading || Boolean(store.error)" @click="resetToDefaults">{{ SA_UI.restoreDefaults }}</n-button>
          <n-button size="small" :disabled="draft.length >= SELECTION_ACTIONS_MAX_ITEMS || store.loading || store.saving || Boolean(store.error)" @click="handleAdd">{{ SA_UI.addItem }}</n-button>
        </div>
      </div>

      <!-- 保存失败常驻提示（与 AgentSuggestionsPanel 同款）：toast 会自动消失，失败状态保留到
           下次保存结算为止；不替换下方可编辑列表，重试即重跑保存校验与提交 -->
      <n-alert v-if="saveError" :title="saveError" type="error" show-icon :closable="false" class="actions-save-error">
        <template #default>
          <n-button size="small" :disabled="Boolean(store.error)" :loading="store.saving" @click="handleSave">{{ SA_UI.retrySave }}</n-button>
        </template>
      </n-alert>
      <div v-if="store.loading" class="actions-loading"><n-skeleton text :repeat="3" /></div>
      <div v-else-if="store.error" class="actions-error">
        <n-alert :title="store.error" type="error" show-icon />
        <n-button size="small" @click="handleRetryLoad">{{ SA_UI.retry }}</n-button>
      </div>
      <div v-else class="actions-list">
        <!-- 草稿被删空时列表区只剩「共 0 项」一片空白：前置引导明示保存下限与还原入口，替代保存后才见的事后报错 -->
        <p v-if="draft.length === 0" class="actions-empty-guide">{{ SA_UI.emptyGuide }}</p>
        <div v-for="(action, index) in draft" :key="action.id" class="action-item">
          <div class="action-row">
            <div class="action-order">
              <button
                type="button"
                class="order-btn"
                :disabled="index === 0 || store.saving"
                :aria-label="SA_UI.moveUp"
                @click="moveUp(index)"
              >↑</button>
              <button
                type="button"
                class="order-btn"
                :disabled="index === draft.length - 1 || store.saving"
                :aria-label="SA_UI.moveDown"
                @click="moveDown(index)"
              >↓</button>
            </div>
            <div class="action-fields">
              <div class="field-row">
                <label class="field-label" :for="`sel-label-${action.id}`">{{ SA_UI.labelField }}</label>
                <n-input :id="`sel-label-${action.id}`" v-model:value="action.label" size="small" :disabled="store.saving" :maxlength="SELECTION_ACTION_LABEL_MAX_LENGTH" show-count class="label-input" :placeholder="SA_UI.labelPlaceholder" />
              </div>
              <div class="field-row">
                <label class="field-label" :for="`sel-prompt-${action.id}`">{{ SA_UI.promptField }}</label>
                <n-input
                  :id="`sel-prompt-${action.id}`"
                  v-model:value="action.prompt"
                  type="textarea"
                  size="small"
                  :disabled="store.saving"
                  :autosize="{ minRows: 2, maxRows: 5 }"
                  :maxlength="SELECTION_ACTION_PROMPT_MAX_LENGTH"
                  :placeholder="SA_UI.promptPlaceholder"
                />
                <div v-if="!hasSelectionPlaceholder(action)" class="ink-field-error">{{ SA_UI.missingPlaceholder }}</div>
              </div>
            </div>
            <n-popconfirm @positive-click="handleRemove(index)">
              <template #trigger>
                <n-button size="small" quaternary type="error" :disabled="store.saving" :aria-label="SA_UI.remove">{{ SA_UI.remove }}</n-button>
              </template>
              {{ fill(SA_UI.removeConfirm, '{label}', action.label || SA_UI.unnamed) }}
            </n-popconfirm>
          </div>
        </div>
        <!-- 内置润色重写预设（shared/selection-actions.ts builtinPolishRewriteAction）不进草稿表：
             其入口固定在选区工具栏 ⚡ 按钮与右键菜单，不可删改；此处仅作说明，保证动作清单真源全覆盖 -->
        <p class="actions-empty-guide">{{ builtinPolishNote }}</p>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useMessage } from 'naive-ui'
import type { SelectionActionConfig } from '@shared/selection-actions'
import { builtinPolishRewriteAction, defaultSelectionActions, SELECTION_PLACEHOLDER, normalizeSelectionActions } from '@shared/selection-actions'
import { replacePlaceholder } from '@shared/text-template'
import { C } from '@shared/app-config'
import { useSelectionActionsStore } from '../../stores/selectionActions'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { useOrderedDraftList } from './useOrderedDraftList'

const store = useSelectionActionsStore()
const message = useMessage()
const { confirm } = useConfirmDialog()
/** 面板文案（取值真源 defaults/constants.json selectionActions.ui） */
const SA_UI = C().selectionActions.ui
/** 快捷操作条数/按钮名/提示词长度上限（模板消费；取值真源 defaults/constants.json selectionActions 段） */
const SELECTION_ACTIONS_MAX_ITEMS = C().selectionActions.maxItems
const SELECTION_ACTION_LABEL_MAX_LENGTH = C().selectionActions.labelMaxLength
const SELECTION_ACTION_PROMPT_MAX_LENGTH = C().selectionActions.promptMaxLength

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder

/** 编辑草稿：排序/改名/改提示词全部本地进行，点保存一次性提交；
 *  dirty 同步/重建/上下移/重试/保存失败消费样板经 useOrderedDraftList（与 AgentSuggestionsPanel 共用）。
 *  声明先于 countSummary/builtinPolishNote（两者闭包引用 draft.value，后置声明留 TDZ 脆弱） */
const draft = ref<SelectionActionConfig[]>([])
/** 保存失败常驻提示（下次保存开始时清除，成功保持为空，失败刷新文案；孪生面板同口径） */
const saveError = ref<string | null>(null)

const countSummary = computed(() =>
  fill(fill(SA_UI.countSummary, '{count}', String(draft.value.length)), '{max}', String(SELECTION_ACTIONS_MAX_ITEMS)))
const builtinPolishNote = computed(() => fill(SA_UI.builtinPolishNote, '{label}', builtinPolishRewriteAction().label))

/** 工作空间未就绪判定：main 端 selectionActionsGet 对未初始化工作空间抛
 *  uiMessages.workspaceNotReady（settings.ts requireWorkspaceRoot），经 describeThrown 原文进 store.error。
 *  包含式比较与 SettingsLayout providers 面板/utils/agent-skills 同口径（IPC 错误消息可能带通道前缀） */
const workspaceNotReady = computed(() =>
  Boolean(store.error) && store.error!.includes(C().uiMessages.workspaceNotReady))

const {
  dirty, resetDraft, retryLoad: handleRetryLoad,
  moveUp, moveDown, removeAt: handleRemove,
  takeSaveError, newItemId
} = useOrderedDraftList<SelectionActionConfig[], SelectionActionConfig>({
  panel: 'selection-actions',
  store,
  draft,
  source: () => store.actions,
  rebuild: () => store.actions.map(a => ({ ...a })),
  getList: () => draft.value,
  setList: list => { draft.value = list }
})

function hasSelectionPlaceholder(action: SelectionActionConfig): boolean {
  return action.prompt.includes(SELECTION_PLACEHOLDER)
}

function handleAdd() {
  // 「新增快捷操作」按钮 :disabled="draft.length >= 上限" 原生阻断超限点击，无需重复守卫
  draft.value = [...draft.value, {
    id: newItemId(),
    label: SA_UI.newItemLabel,
    prompt: SA_UI.newItemPrompt,
  }]
}

async function resetToDefaults() {
  const confirmed = await confirm({
    title: SA_UI.restoreConfirmTitle,
    content: SA_UI.restoreConfirmContent,
    positiveText: SA_UI.restoreDefaults,
    negativeText: SA_UI.cancel,
  })
  if (!confirmed) return
  saveError.value = null
  const ok = await store.save(defaultSelectionActions().map(a => ({ ...a })))
  if (ok) {
    message.success(SA_UI.restoredOk)
    resetDraft()
  } else {
    saveError.value = takeSaveError(SA_UI.restoreFailed)
    message.error(saveError.value)
  }
}

async function handleSave() {
  // 「空列表 ⇒ 回退默认」是 normalizeSelectionActions 的系统级不变式（shared/selection-actions.ts，
  // 主进程保存端同口径）：放行空列表会在「保存成功」提示后把草稿静默重建为默认项，
  // 无声推翻用户清空意图；前置拦截并明示下限（与 PipelinePanel「至少保留一个阶段」同模式）
  if (draft.value.length === 0) {
    message.error(SA_UI.minOneItem)
    return
  }
  // 本地校验：名称非空、提示词含 {selection}；按违规类型分组一次性报出，避免多条违规时多轮往返。
  // 缺名称项无法具名（名称本身缺失），按条数提示；缺占位符项按名称点名（两者皆违规的条目在占位符组以「未命名」兜底）
  const noNameItems = draft.value.filter(a => !a.label.trim())
  const noPlaceholderItems = draft.value.filter(a => !hasSelectionPlaceholder(a))
  if (noNameItems.length > 0 || noPlaceholderItems.length > 0) {
    const parts: string[] = []
    if (noNameItems.length > 0) parts.push(fill(SA_UI.missingNames, '{count}', String(noNameItems.length)))
    if (noPlaceholderItems.length > 0) {
      const names = noPlaceholderItems.map(a => fill(SA_UI.nameQuoteTemplate, '{name}', a.label.trim() || SA_UI.unnamed)).join(SA_UI.nameListSeparator)
      parts.push(fill(SA_UI.missingPlaceholderNames, '{names}', names))
    }
    message.error(parts.join('；'))
    return
  }
  // 归一化去重交给主进程；本地先去重 id 防冲突
  const normalized = normalizeSelectionActions(draft.value)
  saveError.value = null
  const ok = await store.save(normalized)
  if (ok) {
    message.success(SA_UI.savedOk)
    resetDraft()
  } else {
    saveError.value = takeSaveError(SA_UI.saveFailed)
    message.error(saveError.value)
  }
}
</script>

<style scoped>
.actions-panel { display: flex; flex-direction: column; gap: var(--ink-sp-3); }
.actions-toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); }
.actions-count { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.actions-toolbar-btns { display: flex; gap: var(--ink-sp-2); }
.actions-list { display: flex; flex-direction: column; gap: var(--ink-sp-3); }
.action-item {
  padding: var(--ink-sp-3);
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
}
/* 卡片整体不可点击（仅内部控件可交互）：不设 hover 反馈（悬停态只属于可交互元素） */
.action-row { display: flex; align-items: flex-start; gap: var(--ink-sp-3); }
.action-order { display: flex; flex: 0 0 auto; flex-direction: column; gap: var(--ink-sp-1); }
/* 排序钮 28px 见方：原 24px 低于可点击目标舒适下限，字号随档提升 */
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
.action-fields { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: var(--ink-sp-2); }
.field-row { display: flex; flex-direction: column; gap: var(--ink-sp-1); }
.field-label { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); font-weight: 600; }
.label-input { max-width: 260px; }
.actions-empty-guide { margin: 0; padding: var(--ink-sp-4); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); text-align: center; }
.actions-loading { padding: var(--ink-sp-4); }
.actions-save-error { margin-bottom: var(--ink-sp-3); }
.actions-error { padding: var(--ink-sp-4); display: grid; gap: var(--ink-sp-2); }
</style>
