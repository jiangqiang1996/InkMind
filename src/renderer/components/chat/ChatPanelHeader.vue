<!-- 对话面板表头：两侧宿主共用同一实现（收起钮 + 标题槽 + 代理选择器 + 头部动作槽）。
     布局约束单一：代理选择器吃掉头部全部剩余宽度，历史/新会话等动作固定贴右——
     此前两份表头（EditorLayout .panel-header / GlobalAssistantPanel .ga-head）各自维护，
     代理下拉与动作按钮的优先级在窄面板下会互相挤压（审阅模式曾把代理下拉压到只剩两三个字）。
     表头只承载**会话级**动作；审批方式属于输入侧档位，落位在 ChatApprovalSelect（输入区底部工具行，
     与官方 composer 的 permission 控件同处），不占表头宽度。 -->
<template>
  <header class="chat-panel-header">
    <button class="chat-panel-btn" :title="ui.collapse" :aria-label="ui.collapse" data-testid="chat-panel-collapse" @click="emit('collapse')">
      <n-icon :size="16"><ChevronsRight /></n-icon>
    </button>
    <!-- 标题槽：宿主传入面包屑或纯标题（子会话视图的面包屑在消息区顶栏，此处恒为主面板名） -->
    <strong class="chat-panel-title">{{ title }}</strong>
    <!-- 代理选择器独占剩余宽度：flex:1 + min-width:0，压窄时先截断自身而非挤掉动作按钮 -->
    <AgentSelector
      class="chat-panel-agent"
      :agents="agents"
      :current-agent-id="currentAgentId"
      :disabled="agentDisabled"
      :agents-error="agentsError"
      :retry-load-agents="retryLoadAgents"
      @switch="emit('switch-agent', $event)"
    />
    <div class="chat-panel-actions">
      <slot name="actions" />
    </div>
  </header>
</template>

<script setup lang="ts">
import { NIcon } from 'naive-ui'
import { ChevronsRight } from '@vicons/tabler'
import AgentSelector from './AgentSelector.vue'
import { C } from '@shared/app-config'
import type { AgentMeta } from '@shared/types/agent'

withDefaults(defineProps<{
  title: string
  agents: AgentMeta[]
  currentAgentId: string | null
  /** 运行中禁止切换（换代理会清空当前会话的上下文，宿主侧已二次确认） */
  agentDisabled?: boolean
  agentsError?: string | null
  /** 代理清单加载失败时的重试入口（AgentSelector 以 Promise 形态消费） */
  retryLoadAgents?: () => Promise<void>
}>(), {
  agentDisabled: false,
  agentsError: undefined,
  retryLoadAgents: undefined,
})

const emit = defineEmits<{ collapse: []; 'switch-agent': [agentId: string] }>()

const ui = {
  collapse: C().ui.chatPanelUi.collapsePanel,
}
</script>

<style scoped>
.chat-panel-header {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-border-light);
  min-width: 0;
}
/* 收起钮：28px 盒 + hover 底（与 GlobalAssistantPanel .ga-panel-btn 同款） */
.chat-panel-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
}
.chat-panel-btn:hover { background: var(--ink-surface-hover); }
.chat-panel-title {
  flex: 0 0 auto;
  color: var(--ink-text);
  font-size: var(--ink-fs-base);
  font-weight: 600;
  white-space: nowrap;
}
/* 代理选择器：独占剩余宽度并允许收缩；标题在极窄面板下先让位（flex:0 0 auto 不参与收缩） */
.chat-panel-agent { flex: 1 1 auto; width: auto; min-width: 0; }
.chat-panel-actions { display: flex; flex: 0 0 auto; align-items: center; gap: var(--ink-sp-1); }

/* 墨灵 2.0：会话表头轻量层级 */
.chat-panel-header {
  padding: 10px 12px;
  border-bottom-color: var(--ink-border-light);
  background: color-mix(in srgb, var(--ink-panel-raised) 55%, transparent);
}
.chat-panel-title { letter-spacing: 0.01em; }
</style>
