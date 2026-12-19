<!-- 排队区汇总条（插话/排队双通道的排队侧）：排队消息不进消息流，在此聚合展示；
     点开可逐条「提升为插话」（尽快送达）或「撤回」（不再发送）。送达后条目由 store 物化为正式消息。 -->
<template>
  <n-popover trigger="click" placement="top-start" :show-arrow="false" class="pending-dock-popover">
    <template #trigger>
      <button type="button" class="pending-dock" :title="title">
        <n-icon class="pending-dock-icon"><Clock /></n-icon>
        <span class="pending-dock-count">{{ countLabel }}</span>
        <span v-if="firstText" class="pending-dock-preview">{{ firstText }}</span>
      </button>
    </template>
    <div class="pending-dock-list" role="list">
      <div class="pending-dock-header">{{ title }}</div>
      <div v-for="item in items" :key="item.id" class="pending-dock-item" role="listitem">
        <span
          v-if="item.delivery === 'after'"
          class="pending-dock-item-tag"
          :title="afterHint"
        >{{ afterTag }}</span>
        <span class="pending-dock-item-text" :title="item.text">{{ item.text }}</span>
        <div class="pending-dock-item-actions">
          <!-- 在途禁用：双击不发第二次 IPC（主进程会以「已送达」拒绝并弹矛盾提示） -->
          <n-button text size="small" :title="promoteHint" class="pending-dock-action" :disabled="inFlightIds.has(item.id)" @click="emit('promote', item.id)">{{ promoteLabel }}</n-button>
          <n-button text size="small" :title="cancelHint" class="pending-dock-action" :disabled="inFlightIds.has(item.id)" @click="emit('cancel', item.id)">{{ cancelLabel }}</n-button>
        </div>
      </div>
    </div>
  </n-popover>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { NButton, NIcon, NPopover } from 'naive-ui'
import { Clock } from '@vicons/tabler'
import type { PendingQueueItem } from '@shared/types'
import { C } from '@shared/app-config'

const props = withDefaults(defineProps<{
  items: readonly PendingQueueItem[]
  /** 管理动作在途的条目 id（chat store 的 pendingActionsInFlight）：按钮据此禁用 */
  inFlightIds?: ReadonlySet<string>
}>(), { inFlightIds: () => new Set<string>() })
const emit = defineEmits<{
  promote: [pendingId: string]
  cancel: [pendingId: string]
}>()

const countLabel = computed(() => `${C().uiMessages.pendingQueueDock} ${props.items.length}`)
const firstText = computed(() => props.items[0]?.text.replaceAll('\n', ' ') ?? '')
const title = computed(() => C().uiMessages.pendingQueueDockTitle.replace('{count}', String(props.items.length)))
const promoteLabel = computed(() => C().uiMessages.pendingPromote)
const promoteHint = computed(() => C().uiMessages.pendingPromoteHint)
const cancelLabel = computed(() => C().uiMessages.pendingCancel)
const cancelHint = computed(() => C().uiMessages.pendingCancelHint)
const afterTag = computed(() => C().uiMessages.pendingAfterTag)
const afterHint = computed(() => C().uiMessages.pendingAfterHint)
</script>

<style scoped>
.pending-dock {
  display: flex;
  width: 100%;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border: 1px dashed var(--ink-line-strong);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-xs);
  text-align: left;
}
.pending-dock:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
.pending-dock-icon { flex: 0 0 auto; }
.pending-dock-count { flex: 0 0 auto; color: var(--ink-text); font-weight: 600; }
.pending-dock-preview { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pending-dock-list { display: flex; flex-direction: column; gap: var(--ink-sp-1); max-width: 420px; max-height: 320px; overflow-y: auto; }
.pending-dock-header { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pending-dock-item { display: flex; align-items: center; gap: var(--ink-sp-2); padding: var(--ink-sp-1) 0; border-top: 1px solid var(--ink-line); }
.pending-dock-item-tag { flex: 0 0 auto; padding: 0 4px; border-radius: var(--ink-radius-sm); background: var(--ink-accent-soft); color: var(--ink-accent); font-size: var(--ink-fs-micro); line-height: 1.5; }
.pending-dock-item-text { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--ink-text); font-size: var(--ink-fs-sm); text-overflow: ellipsis; white-space: nowrap; }
.pending-dock-item-actions { display: flex; flex: 0 0 auto; gap: var(--ink-sp-1); }
.pending-dock-action { padding: 0 var(--ink-sp-1); color: var(--ink-accent); font-size: var(--ink-fs-xs); }
</style>
