<template>
  <!-- div + role=group：section 带 aria-label 会注册为 landmark，聊天流中大量卡片会污染地标导航 -->
  <!-- agentLabel 为发起委派的父代理（子会话继承父代理身份/权限，dsh 不上报子代理自身类型）：
       文案显式标注委派关系，避免误读为子代理自身身份 -->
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
    </div>
    <div class="sub-agent-meta">
      <span v-if="model.toolCount > 0">{{ model.toolCount }} 次工具调用</span>
    </div>
    <p v-if="model.state === 'running' && !model.outputPreview" class="agent-note">子代理正在执行，等待输出…</p>
    <p v-if="model.outputPreview" class="sub-agent-preview" :style="previewStyle" :title="model.outputPreview">{{ model.outputPreview }}</p>
    <p v-if="sub.error" class="sub-agent-error">{{ sub.error }}</p>
    <!-- 进入子会话：消息流内入口。子会话视图由 ChatMessageList 接管整个消息区，
     「回复子会话」输入行也在那里，故本卡片只承担进入这一个动作 -->
    <n-button text size="small" data-testid="sub-agent-enter" @click="emit('enter')">
      {{ UI.enterLabel }}
    </n-button>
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

/** 缩进层级上限：depth>1 时每级左侧缩进加深一个 --ink-sp-4，超过上限按上限渲染
 *  （旧实现 Math.min(depth,4)-1 与注释「上限 3 级」两处独立真源，收敛为具名常量单一真源） */
const MAX_INDENT_LEVELS = 3
/** 嵌套深度：缺省按 1（根会话直接子代理）；L 前缀进标题 */
const depth = computed(() => Math.max(1, Math.trunc(props.sub.depth ?? 1)))
const depthIndentStyle = computed(() =>
  depth.value > 1 ? { marginLeft: `calc(${Math.min(depth.value - 1, MAX_INDENT_LEVELS)} * var(--ink-sp-4))` } : undefined,
)

/** 输出预览行夹：预览只是「子代理在做什么」的一句提示，不该在对话流里占三四行把正文挤走。
 *  夹断行数走 constants（禁硬编码）；完整输出进子会话视图（同一 sub 数据，不另存副本） */
const previewStyle = computed(() => ({ '--sub-preview-lines': `${C().ui.subPreviewClampLines}` }))
</script>
