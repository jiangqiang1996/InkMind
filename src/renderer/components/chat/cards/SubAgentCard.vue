<template>
  <!-- 子代理活动行（官方 Session 面板子智能体活动行同款紧凑单行）：
       状态点 + 标题/来源 + 工具数 + 一行输出预览 + 进入子会话按钮。
       原实现是带蓝底/多行预览的大卡片，多个委派会占据大量消息区高度；现收为可扫描的紧凑行。 -->
  <div
    class="agent-card sub-agent-card"
    role="group"
    :style="depthIndentStyle"
    :data-state="model.state"
    :aria-label="`子会话（由 ${sub.agentLabel ?? sub.agentId} 发起，嵌套深度 ${depth}）`"
  >
    <div class="agent-card-header">
      <strong>🧩 L{{ depth }} 子会话（由 {{ sub.agentLabel ?? sub.agentId }} 发起）</strong>
      <span role="status" :class="{ failed: model.state === 'error' }">{{ model.stateLabel }}</span>
      <n-button text size="tiny" data-testid="sub-agent-enter" @click="emit('enter')">
        {{ UI.enterLabel }}
      </n-button>
    </div>
    <div v-if="model.toolCount > 0 || model.outputPreview || error" class="sub-agent-meta">
      <span v-if="model.toolCount > 0" class="sub-agent-tools">{{ model.toolCount }} 次工具调用</span>
      <span v-if="model.outputPreview" class="sub-agent-preview" :style="previewStyle" :title="model.outputPreview">{{ model.outputPreview }}</span>
      <span v-else-if="model.state === 'running'" class="agent-note">子代理正在执行，等待输出…</span>
      <span v-if="error" class="sub-agent-error">{{ error }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { NButton } from 'naive-ui'
import { subAgentRowModel, type SubAgentRowModel } from '../../../utils/chat-cards'
import { C } from '@shared/app-config'
import type { SubSessionCard } from '@shared/types'

const props = defineProps<{ sub: SubSessionCard }>()
const emit = defineEmits<{ enter: [] }>()

const UI = {
  enterLabel: '进入子代理会话 →',
}

const model = computed<SubAgentRowModel>(() => subAgentRowModel({
  status: props.sub.status,
  text: props.sub.text,
  toolCount: props.sub.toolEvents?.length ?? 0,
}))
const error = computed(() => props.sub.error ?? '')

/** 缩进层级上限：depth>1 时每级左侧缩进加深一个 --ink-sp-4，超过上限按上限渲染 */
const MAX_INDENT_LEVELS = 3
const depth = computed(() => Math.max(1, Math.trunc(props.sub.depth ?? 1)))
const depthIndentStyle = computed(() =>
  depth.value > 1 ? { marginLeft: `calc(${Math.min(depth.value - 1, MAX_INDENT_LEVELS)} * var(--ink-sp-4))` } : undefined,
)

/** 输出预览行夹：预览只是「子代理在做什么」的一句提示，夹断行数走 constants 真源。 */
const previewStyle = computed(() => ({ '--sub-preview-lines': `${C().ui.subPreviewClampLines}` }))
</script>

<style scoped>
.agent-card.sub-agent-card {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: var(--ink-sp-1);
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border-color: var(--ink-line);
  background: transparent;
}
.agent-card.sub-agent-card[data-state='running'] { border-color: var(--ink-accent-line); }
.sub-agent-card .agent-card-header {
  justify-content: flex-start;
  gap: var(--ink-sp-1);
  min-width: 0;
}
.sub-agent-card .agent-card-header > strong {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sub-agent-card .agent-card-header > span[role='status'] {
  flex: 0 0 auto;
  font-size: var(--ink-fs-micro);
}
.sub-agent-card .agent-card-header::before {
  content: '';
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: var(--ink-radius-pill);
  background: var(--ink-text-disabled);
}
.sub-agent-card[data-state='running'] .agent-card-header::before { background: var(--ink-accent); }
.sub-agent-card[data-state='done'] .agent-card-header::before { background: var(--ink-success); }
.sub-agent-card[data-state='error'] .agent-card-header::before { background: var(--ink-error); }
.sub-agent-card .agent-card-header :deep(.n-button) {
  flex: 0 0 auto;
  margin-left: auto;
  font-size: var(--ink-fs-micro);
}
.sub-agent-meta {
  display: flex;
  align-items: baseline;
  gap: var(--ink-sp-2);
  min-width: 0;
  margin-top: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-micro);
}
.sub-agent-tools { flex: 0 0 auto; }
.sub-agent-card .sub-agent-preview {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  line-height: 1.5;
}
.sub-agent-card .agent-note { margin: 0; font-size: var(--ink-fs-micro); }
.sub-agent-card .sub-agent-error { margin: 0; font-size: var(--ink-fs-micro); }
</style>
