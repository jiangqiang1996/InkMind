<!-- 会话交互坞：输入区之下、面板底部的固定两段区（授权确认卡 → 问答卡）。
     两侧宿主（小说工作台右栏 / 列表窗全局助手）共用同一实现、同一位置与同一顺序，
     且都挂在「历史浏览 / 子会话」这类消息区替换视图之外——这三类都是阻塞型交互
     （不答就不推进、不批就不落盘），回看历史或查看子会话期间也必须能作答。

     顺序按「离输入框由远到近」：确认卡次之，问答卡最贴近底部——它阻塞当轮回合，
     是此刻唯一必须立刻处理的。 -->
<template>
  <section
    v-if="hasAnySection"
    class="chat-action-dock"
    :style="dockStyle"
    :aria-label="dockAria"
    data-testid="chat-action-dock"
  >
    <!-- 第一段：授权确认卡（仅列表窗有：只有全局助手能发起全局变更；小说窗恒空） -->
    <section v-if="showActions" class="dock-section dock-actions" aria-label="操作确认队列">
      <p v-if="actionsError" class="dock-actions-error" role="alert">
        {{ actionsError }}
        <n-button size="tiny" quaternary type="primary" @click="emit('reload-actions')">{{ dockUi.reload }}</n-button>
      </p>
      <GlobalActionCard
        v-for="card in actions"
        :key="card.id"
        :action="card"
        :busy="actionBusyId === card.id"
        :disabled="Boolean(actionBusyId) && actionBusyId !== card.id"
        @confirm="emit('confirm-action', $event)"
        @discard="emit('discard-action', $event)"
      />
    </section>

    <!-- 第二段：审批卡（manual 模式：有副作用的工具调用等待批准） -->
    <template v-if="showApprovals">
      <ApprovalCard v-for="item in approvals.pending" :key="item.requestId" :payload="item" />
    </template>

    <!-- 第三段：问答卡（每张卡自带内滚与提交行 sticky；多张按到达顺序纵排） -->
    <template v-if="showQuestions">
      <QuestionCard v-for="question in questions.pending" :key="question.requestId" :payload="question" />
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { NButton } from 'naive-ui'
import GlobalActionCard from '../workspace/GlobalActionCard.vue'
import QuestionCard from './cards/QuestionCard.vue'
import ApprovalCard from './cards/ApprovalCard.vue'
import { useQuestionsStore } from '../../stores/questions'
import { useApprovalStore } from '../../stores/approval'
import { C } from '@shared/app-config'
import type { GlobalActionCard as GlobalActionCardType } from '@shared/types/global-assistant'

const props = defineProps<{
  /** 全局确认卡队列（小说窗恒传空数组：只有全局助手能发起全局变更） */
  actions: GlobalActionCardType[]
  actionsError?: string | null
  actionBusyId?: string | null
}>()

const emit = defineEmits<{
  'confirm-action': [actionId: string]
  'discard-action': [actionId: string]
  'reload-actions': []
}>()

const questions = useQuestionsStore()
const approvals = useApprovalStore()
const dockAria = C().ui.chatPanelUi.dockAria
const dockUi = { reload: C().uiMessages.retryActions }

// 三段全部常显（宿主把坞体挂在消息区替换视图之外，历史浏览/子会话期间照样可达）；
// 无内容的段不渲染（section v-if + 空段不占位）
const showActions = computed(() => props.actions.length > 0 || Boolean(props.actionsError))
const showApprovals = computed(() => approvals.pending.length > 0)
const showQuestions = computed(() => questions.pending.length > 0)
const hasAnySection = computed(() => showActions.value || showApprovals.value || showQuestions.value)

/** 坞体高度上限：视口占比与绝对上限取小。不设最小高度——两段都是内容驱动，
 *  空段不占位；末段无硬下限是因为问答卡自身有内滚与 sticky 提交行，压矮了仍可操作 */
const dockStyle = computed(() => ({
  maxHeight: `min(${Math.round(C().ui.chatPanel.dockMaxHeightRatio * 100)}vh, ${C().ui.chatPanel.dockMaxHeightPx}px)`,
}))
</script>

<style scoped>
/* 交互坞：flex:0 0 auto 不参与压缩（压缩会把分段内容挤出 overflow:hidden 裁剪区，
   条目「可见」却点不中）。高度上限由脚本区 dockStyle 收敛，坞内统一滚动 */
.chat-action-dock {
  display: flex;
  flex: 0 0 auto;
  min-height: 0;
  flex-direction: column;
  overflow-y: auto;
  overscroll-behavior: contain;
  border-top: 1px solid var(--ink-line);
  background: var(--ink-panel-sub);
}
/* 确认卡段：加载失败行必须留在坞内顶部（静默失败会让遗留确认卡凭空消失） */
.dock-section { display: flex; flex-direction: column; gap: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-3); }
.dock-actions { border-bottom: 1px solid var(--ink-line); }
/* 终态回执行已是 24px 单行披露行，段内 gap 收到 --ink-sp-1：多张历史回执叠放时不至于
   靠行距堆出几十像素假高度，把消息区挤掉（终态卡本身不再撑高，见 GlobalActionCard） */
.dock-actions:has(.action-card-settled) { gap: var(--ink-sp-1); }
.dock-actions-error { display: flex; align-items: center; gap: var(--ink-sp-1); margin: 0; color: var(--ink-error); font-size: var(--ink-fs-xs); }
/* 问答卡段：每张卡是坞内的独立 flex 项，卡间留分隔；卡自身内滚 + 提交行 sticky */
.chat-action-dock :deep(.qcard) { margin: var(--ink-sp-2) var(--ink-sp-3) 0; }
.chat-action-dock :deep(.qcard:last-child) { margin-bottom: var(--ink-sp-2); }
</style>