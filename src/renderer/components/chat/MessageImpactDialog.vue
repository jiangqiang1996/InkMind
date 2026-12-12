<template>
  <!-- 文件影响面板：就地丢弃族动作（回退/编辑/重新生成）被丢弃范围含版本化写入时，
       执行对话动作前显式确认文件是否一并回滚（默认回滚；分支/复制永不触发） -->
  <n-modal
    :show="show"
    preset="card"
    :title="UA.impactTitle"
    class="ink-modal-sm"
    :mask-closable="false"
    :aria-label="UA.impactTitle"
    @update:show="handleUpdateShow"
    @after-enter="focusChoice"
  >
    <div v-if="plan" class="impact-body" data-testid="impact-dialog">
      <p class="impact-summary">{{ summary }}</p>
      <ul class="impact-files">
        <li
          v-for="(file, index) in plan.files"
          :key="`${file.path}:${index}`"
          class="impact-file"
          :data-testid="`impact-file-${index}`"
        >
          <span class="impact-file-path" :title="file.path">{{ file.path }}</span>
          <span class="impact-file-lines">+{{ file.added }} / −{{ file.removed }}</span>
        </li>
      </ul>
      <!-- 小说窗口：完整选项（默认回滚，回滚本身可在版本历史中再次恢复） -->
      <div v-if="rollbackAvailable" class="impact-options" role="radiogroup" :aria-label="UA.impactTitle">
        <label class="impact-option" :class="{ active: choice === 'rollback' }" data-testid="impact-rollback-option">
          <input ref="rollbackRadio" v-model="choice" type="radio" name="impact-choice" value="rollback" />
          <span>{{ UA.impactRollbackOption }}</span>
        </label>
        <label class="impact-option" :class="{ active: choice === 'keep' }" data-testid="impact-keep-option">
          <input v-model="choice" type="radio" name="impact-choice" value="keep" />
          <span>{{ UA.impactKeepOption }}</span>
        </label>
      </div>
      <!-- 列表窗：没有编辑器缓冲与回滚执行器，降级为信息 + 仅丢弃对话 -->
      <p v-else class="impact-ga-note">{{ UA.impactGaNote }}</p>
    </div>
    <template #footer>
      <n-button data-testid="impact-cancel" @click="handleCancel">{{ UA.impactCancel }}</n-button>
      <n-button type="primary" data-testid="impact-confirm" @click="handleConfirm">{{ UA.impactConfirm }}</n-button>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { NButton, NModal } from 'naive-ui'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { useModalAutofocus } from '../../composables/useModalAutofocus'
import type { DiscardedFilesPlan } from '../../stores/chat'

interface Props {
  show: boolean
  /** 被丢弃范围的统计计划（两 store 的 DiscardedFilesPlan 结构同构；null = 无挂起面板） */
  plan: DiscardedFilesPlan | null
  /** 是否可回滚文件：小说窗口注册了回滚执行器 → true；列表窗无编辑器链路 → false（信息降级） */
  rollbackAvailable: boolean
}

const props = defineProps<Props>()

const emit = defineEmits<{
  confirm: [rollback: boolean]
  cancel: []
}>()

/** 消息操作文案（真源 constants ui.chatMessageActions） */
const UA = C().ui.chatMessageActions

/** 单选值：默认「同时回滚」（列表窗无可选项，按仅丢弃对话处理） */
const choice = ref<'rollback' | 'keep'>('rollback')
/** 打开即聚焦首个选项（小说窗口才有选项组；列表窗降级视图 ref 为 null，静默跳过） */
const rollbackRadio = ref<HTMLInputElement | null>(null)
const focusChoice = useModalAutofocus(rollbackRadio)

const summary = computed(() => {
  const plan = props.plan
  if (!plan) return ''
  return replacePlaceholder(
    replacePlaceholder(UA.impactSummary, '{messages}', String(plan.messageCount)),
    '{files}', String(plan.files.length),
  )
})

function handleConfirm(): void {
  emit('confirm', props.rollbackAvailable && choice.value === 'rollback')
}
function handleCancel(): void {
  emit('cancel')
}
/** n-modal 关闭路径（右上角关闭钮）= 取消；确认/取消按钮走各自事件 */
function handleUpdateShow(value: boolean): void {
  if (!value) handleCancel()
}

// 面板打开即注册 Escape 层：有分发器的宿主（小说窗口）由仲裁栈消费并让 n-modal 的内置处理让位，
// 一次按键只关这一层；无分发器的宿主（列表窗）由 n-modal 自管 Esc，落回 handleUpdateShow 取消
let unregisterEscape: (() => void) | null = null
watch(() => props.show, show => {
  if (!show) {
    unregisterEscape?.()
    unregisterEscape = null
    return
  }
  choice.value = props.rollbackAvailable ? 'rollback' : 'keep'
  unregisterEscape = registerEscapeLayer(() => {
    handleCancel()
    return true
  })
}, { immediate: true })
onUnmounted(() => {
  unregisterEscape?.()
  unregisterEscape = null
})
</script>

<style scoped>
.impact-body { display: flex; flex-direction: column; gap: var(--ink-sp-3); }
.impact-summary { margin: 0; color: var(--ink-text); font-size: var(--ink-fs-sm); line-height: 1.7; }
/* 文件清单：面板内独立有界滚动（文件多时不把选项与按钮顶出视口） */
.impact-files {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-1);
  max-height: 220px;
  overflow-y: auto;
  margin: 0;
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-md);
  background: var(--ink-bg-sub);
  list-style: none;
}
.impact-file { display: flex; align-items: baseline; gap: var(--ink-sp-2); font-size: var(--ink-fs-xs); }
.impact-file-path { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--ink-text-sub); font-family: var(--ink-font-mono); text-overflow: ellipsis; white-space: nowrap; }
.impact-file-lines { flex: 0 0 auto; color: var(--ink-text-sub); font-family: var(--ink-font-mono); }
.impact-options { display: flex; flex-direction: column; gap: var(--ink-sp-2); }
.impact-option {
  display: flex;
  align-items: flex-start;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-md);
  color: var(--ink-text);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
  line-height: 1.7;
}
.impact-option.active { border-color: var(--ink-accent-line); background: var(--ink-accent-soft); }
.impact-option input { flex: 0 0 auto; margin-top: 3px; accent-color: var(--ink-accent); }
.impact-ga-note {
  margin: 0;
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  line-height: 1.7;
}
</style>
