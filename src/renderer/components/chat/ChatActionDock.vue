<!-- 对话输入区接管席位（官方 conversation.composer chain 语义）：
     有待处理交互（问答卡优先于审批卡，与官方 chain 优先级一致）时，单张交互卡接管整个输入区，
     普通输入区隐藏——多个在途请求不再堆叠挤压消息区，卡体自带高度上限与内部滚动。
     无待处理交互时原样渲染默认输入区插槽（历史会话打开且无交互时留空，由宿主保留历史列表）。 -->
<template>
  <template v-if="activeQuestion || activeApproval">
    <section
      class="chat-action-dock"
      :data-interaction="activeQuestion ? 'question' : 'approval'"
      :aria-label="dockAria"
      data-testid="chat-action-dock"
    >
      <QuestionCard
        v-if="activeQuestion"
        :key="activeQuestion.requestId"
        :payload="activeQuestion"
      />
      <ApprovalCard
        v-else-if="activeApproval"
        :key="activeApproval.requestId"
        :payload="activeApproval"
      />
    </section>
  </template>
  <template v-else-if="!historyOpen">
    <slot />
  </template>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import QuestionCard from './cards/QuestionCard.vue'
import ApprovalCard from './cards/ApprovalCard.vue'
import { useQuestionsStore } from '../../stores/questions'
import { useApprovalStore } from '../../stores/approval'
import { C } from '@shared/app-config'

withDefaults(defineProps<{
  /** 历史会话列表打开时普通输入区隐藏；阻塞型交互卡仍可接管显示 */
  historyOpen?: boolean
}>(), {
  historyOpen: false,
})

const questions = useQuestionsStore()
const approvals = useApprovalStore()
const dockAria = C().ui.chatPanelUi.dockAria
const activeQuestion = computed(() => questions.pending[0] ?? null)
const activeApproval = computed(() => approvals.pending[0] ?? null)
</script>

<style scoped>
/* 接管席位：flex:0 0 auto 不参与压缩；单卡自身限高并内部滚动，不再由坞体统一滚动 */
.chat-action-dock {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  padding: 8px 12px 10px;
  border-top: 1px solid var(--ink-border-light);
  background: color-mix(in srgb, var(--ink-panel-sub) 52%, transparent);
}
@media (max-width: 720px) {
  .chat-action-dock { padding: 6px 8px 8px; }
}
/* 预留表头和一行消息，卡片正文沿用各自的滚动区。 */
@container assistant (max-height: 500px) {
  .chat-action-dock { max-height: calc(100cqh - 112px); padding-block: 4px; }
}
</style>
