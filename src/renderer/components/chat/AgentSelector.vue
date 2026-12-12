<template>
  <div class="agent-selector">
    <n-select
      :value="currentAgentId"
      :disabled="disabled"
      placeholder="选择代理"
      class="agent-select"
      :options="agentOptions"
      @update:value="handleChange"
    />
    <!-- 代理列表加载失败的持久错误态：一次性 toast 转瞬即逝后只剩空下拉与「请先选择代理」禁用输入，
         用户无从恢复；错误行常驻 + 重试入口（loadAgents 内部已捕获异常，重试失败会重新置错） -->
    <div v-if="visibleError" class="agents-error" role="alert">
      <span class="agents-error-text">{{ visibleError }}</span>
      <n-button text size="tiny" type="primary" :loading="retrying" @click="retryLoadAgents">重试</n-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AgentMeta } from '@shared/types/agent'
import { useChatStore } from '../../stores/chat'

interface Props {
  agents: AgentMeta[]
  /** 受控模式：父组件（EditorLayout）绑定 :current-agent-id + @switch，由 chat store 回写值 */
  currentAgentId: string | null
  disabled?: boolean
  agentsError?: string | null
  retryLoadAgents?: () => Promise<void>
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false
})

const emit = defineEmits<{
  switch: [agentId: string]
}>()

/** 错误态与重试入口直接读 chat store（与 ChatInput 同一消费模式；宿主无需追加接线） */
const chat = useChatStore()
const visibleError = computed(() => props.agentsError !== undefined ? props.agentsError : chat.agentsError)
const retrying = ref(false)
async function retryLoadAgents() {
  retrying.value = true
  try {
    if (props.retryLoadAgents) await props.retryLoadAgents()
    else await chat.loadAgents()
  } finally {
    retrying.value = false
  }
}

const agentOptions = computed(() =>
  props.agents.map(agent => ({
    label: agent.label,
    value: agent.agentId,
  }))
)

const handleChange = (value: string) => {
  if (props.currentAgentId === value) return
  // 只发一次 switch：由 chat store 的 switchAgent 统一处理（内部会更新 currentAgent）
  emit('switch', value)
}
</script>

<style scoped>
.agent-selector {
  width: 100%;
}

.agent-select {
  width: 100%;
}

.agents-error {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  margin-top: var(--ink-sp-1);
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border: 1px solid var(--ink-error);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-surface-error);
  color: var(--ink-error);
  font-size: var(--ink-fs-xs);
}
.agents-error-text { flex: 1 1 auto; min-width: 0; line-height: 1.5; }
</style>
