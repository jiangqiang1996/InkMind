<!-- 占满式子会话视图：子代理内部会话接管整个消息区，面包屑与「回复子会话」输入行占据面板上下缘。
     原实现把检视器渲染在消息流滚动容器内部（带边框卡片 + min-height:60vh），视觉上永远是
     「消息流里的一张卡」，长会话被卡片边框与内边距挤窄。此组件是消息区的互斥兄弟节点，
     占满可用高度、无卡片边框，正文是唯一滚动宿主（.sub-session-body 保留 scrollbar-gutter）。

     面包屑上移到面板最外层左上角：它承担唯一导航职责（返回主会话），交互坞不重复导航——
     子会话占满的是消息区，交互坞与输入区保持原样，故授权确认卡、问答卡
     在子会话视图下全部照常可达。 -->
<template>
  <div class="sub-session-view" role="group" :aria-label="`子会话（由 ${sub.agentLabel ?? sub.agentId} 发起）`">
    <!-- 面包屑：返回主会话 + 子会话来源 + 深度 + 状态徽标 + 运行计时 -->
    <div class="sub-session-breadcrumb">
      <button type="button" class="crumb-back" :title="UI.backToMain" :aria-label="UI.backToMain" data-testid="sub-session-back" @click="emit('back')">
        <n-icon :size="13"><ArrowLeft /></n-icon>
        {{ UI.backToMain }}
      </button>
      <span class="crumb-sep">/</span>
      <span class="crumb-current">{{ title }}</span>
      <span v-if="nested" class="crumb-depth" :title="UI.depthTitle">{{ UI.depthLabel }} {{ sub.depth ?? 1 }}</span>
      <span :class="['sub-state', sub.status]">{{ STATE_LABELS[sub.status] }}</span>
      <span v-if="sub.status === 'running'" class="sub-clock" role="status" aria-live="off">{{ clockText }}</span>
      <n-button size="tiny" quaternary data-testid="sub-session-copy" @click="copyTranscript">{{ UI.copy }}</n-button>
    </div>

    <!-- 子会话正文：严格按执行顺序渲染（思考/工具/正文交错），无输出时给出空态提示 -->
    <div ref="bodyRef" class="sub-session-body" @scroll.passive="handleScroll">
      <template v-for="(item, idx) in timelineItems" :key="item.kind === 'tool' ? `tool:${item.tool.id}` : `${item.kind}:${idx}`">
        <ThinkCard v-if="item.kind === 'reasoning' && item.reasoning.content" :reasoning="item.reasoning" />
        <ToolCallCard v-else-if="item.kind === 'tool'" :tool="item.tool" />
        <!-- 类名沿用 chat-cards.css 全局样式 .reasoning-body（共享样式文件由 main.ts 引入） -->
        <div v-else-if="item.kind === 'text' && item.text.trim()" class="reasoning-body">{{ item.text }}</div>
      </template>
      <div v-if="!timelineItems.length" class="sub-session-empty">
        {{ sub.status === 'running' ? UI.runningEmpty : UI.empty }}
      </div>
      <p v-if="sub.error" class="sub-agent-error">{{ sub.error }}</p>
    </div>

    <!-- 「回复子会话」：子会话不能直接向用户提问（官方 DELEGATED_CALLER 守卫硬约束），
         需要澄清时用户把答复追加到主会话，由主会话（有提问权的那一方）代为转问或执行。
         运行中也恒显：子代理执行到一半需要澄清是最需要答复的时刻。
         提交后宿主发往主会话并把本视图收起，用户立刻看到自己那条消息落在主会话里。
         宿主未提供发送通道（悬浮窗助手）时整行不渲染——给出点了没反应的输入框是假入口。 -->
    <form v-if="replyHandler" class="sub-session-reply" @submit.prevent="submitReply">
      <input
        v-model="replyText"
        class="sub-session-reply-input"
        :placeholder="UI.replyPlaceholder"
        :aria-label="UI.replyPlaceholder"
        :disabled="replySending"
        data-testid="sub-session-reply-input"
      />
      <n-button size="small" type="primary" attr-type="submit" :disabled="!replyText.trim()" :loading="replySending" data-testid="sub-session-reply-submit">
        {{ UI.replySubmit }}
      </n-button>
    </form>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { NButton, NIcon } from 'naive-ui'
import { ArrowLeft } from '@vicons/tabler'
import ThinkCard from './ThinkCard.vue'
import ToolCallCard from './ToolCallCard.vue'
import { isScrollAtBottom } from '../../../utils/chat-scroll'
import { STATE_LABELS, formatElapsed, turnStatusClockAfterMs } from '../../../utils/chat-cards'
import { toolSignature } from '../tool-signature'
import { normalizeTimelineOrder } from '../../../utils/chat-timeline'
import { discreteMessage } from '../../../composables/discrete'
import { copyTextToClipboard } from '../../../utils/clipboard'
import { C } from '@shared/app-config'
import type { ChatTimelineItem, SubSessionCard } from '@shared/types'

const props = defineProps<{
  sub: SubSessionCard
  /** 答复提交通道：返回是否已送达主会话。缺省（悬浮窗助手无发送宿主）时不渲染回复行 */
  replyHandler?: (text: string) => Promise<boolean>
}>()
const emit = defineEmits<{ back: [] }>()

const UI = C().subSessionView

/** 时间线：子会话事件统一归约入 timeline（无旧布局回退——历史子会话卡片同样携带时间线） */
const timelineItems = computed<ChatTimelineItem[]>(() => normalizeTimelineOrder(props.sub.timeline ?? []))

/** 标题：子会话名 + 发起方代理（与 SubAgentCard 文案同款口径） */
const title = computed(() => props.sub.agentLabel ?? props.sub.agentId)
/** 嵌套委派深度 ≥2 才显示标记（根会话直子即第一层，无需标注） */
const nested = computed(() => (props.sub.depth ?? 1) >= 2)

/** dsh-web ChatView 范式：pinned 时新内容跟随滚动到底，用户上滚即脱锚 */
const bodyRef = ref<HTMLDivElement>()
const pinned = ref(true)

// 滚动脱锚判定由模板 @scroll 托管（Vue 自动随元素卸载清理监听），避免手动 addEventListener 泄漏
function handleScroll() {
  const el = bodyRef.value
  if (!el) return
  pinned.value = isScrollAtBottom(el.scrollTop, el.scrollHeight, el.clientHeight)
}

/** 运行中计时：锚点取状态转为 running 的时刻（子会话 start 相），15s 后才展示（同 TurnStatus 口径） */
const startedAt = ref<number | null>(null)
const elapsedMs = ref(0)
let clockTimer: ReturnType<typeof setInterval> | null = null
watch(
  () => props.sub.status,
  status => {
    if (status === 'running') {
      startedAt.value = Date.now()
      elapsedMs.value = 0
      if (clockTimer) clearInterval(clockTimer)
      clockTimer = setInterval(() => {
        if (startedAt.value) elapsedMs.value = Date.now() - startedAt.value
      }, 1000)
    } else {
      startedAt.value = null
      if (clockTimer) {
        clearInterval(clockTimer)
        clockTimer = null
      }
    }
  },
  { immediate: true },
)
const clockText = computed(() => (elapsedMs.value >= turnStatusClockAfterMs() ? formatElapsed(elapsedMs.value) : ''))

async function copyTranscript(): Promise<void> {
  const text = timelineItems.value
    .map(item => (item.kind === 'text' ? item.text : item.kind === 'tool' ? `[工具] ${item.tool.tool}` : ''))
    .filter(Boolean)
    .join('\n')
  if (!text.trim()) {
    discreteMessage.info(UI.copyEmpty)
    return
  }
  const outcome = await copyTextToClipboard(text)
  if (outcome === 'ok') discreteMessage.success(UI.copyDone)
  else if (outcome === 'failed') discreteMessage.warning(C().ui.chatMessageActions.copyFailed)
}

/** 答复提交：交宿主发往主会话（子会话自身无提问/收答通道）。
 *  输入框只在宿主确认发送受理后清空——失败时保留用户刚打的整段答复 */
const replyText = ref('')
const replySending = ref(false)
async function submitReply(): Promise<void> {
  const text = replyText.value.trim()
  if (!text || !props.replyHandler || replySending.value) return
  replySending.value = true
  try {
    if (await props.replyHandler(text)) {
      if (replyText.value.trim() === text) replyText.value = ''
    }
  } finally {
    replySending.value = false
  }
}

// 依赖源须覆盖 timeline：渲染优先使用 sub.timeline，仅监听回退字段会漏掉时间线新增条目
watch(
  () => [props.sub.reasoning?.content, props.sub.text, props.sub.toolEvents?.length, props.sub.status, props.sub.timeline?.length, toolSignature(props.sub.toolEvents)],
  async () => {
    if (!pinned.value) return
    await nextTick()
    const el = bodyRef.value
    if (el) el.scrollTop = el.scrollHeight
  },
  // 中途点开检视执行中的子会话时立即滚到底，与「跟随执行」意图一致
  { immediate: props.sub.status === 'running' },
)

onUnmounted(() => {
  if (clockTimer) clearInterval(clockTimer)
})
</script>

<style scoped>
/* 视图容器：占满消息区（flex:1 + min-height:0），无卡片边框；原实现有 min-height 视口下限，
   短子会话在矮面板下反而撑出滚动条，此处靠父容器的 flex 分配拿到全部剩余高度 */
.sub-session-view {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  width: 100%;
  overflow: hidden;
  background: transparent;
}
/* 面包屑：面板最外层左上角一行，承载唯一导航职责 + 状态与计时 */
.sub-session-breadcrumb {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-line);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
}
.crumb-back {
  display: inline-flex;
  align-items: center;
  gap: var(--ink-sp-1);
  border: 0;
  background: transparent;
  color: var(--ink-accent);
  cursor: pointer;
  font-size: var(--ink-fs-xs);
  padding: 0;
}
.crumb-back:hover { text-decoration: underline; }
.crumb-sep { color: var(--ink-text-disabled); }
.crumb-current { color: var(--ink-text); font-weight: 600; }
.crumb-depth {
  padding: 0 var(--ink-sp-1);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-xs);
  font-size: var(--ink-fs-micro);
  white-space: nowrap;
}
.sub-state { margin-left: auto; font-size: var(--ink-fs-micro); }
.sub-state.running { color: var(--ink-accent); }
.sub-state.error { color: var(--ink-error); }
.sub-state.done { color: var(--ink-success); }
.sub-clock { font-size: var(--ink-fs-micro); font-variant-numeric: tabular-nums; color: var(--ink-text-disabled); }
.sub-session-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: var(--ink-sp-1);
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: var(--ink-sp-2) var(--ink-sp-4);
  scrollbar-gutter: stable;
}
.sub-session-empty { padding: var(--ink-sp-2) var(--ink-sp-3); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
/* 答复行：与主输入区同处面板下缘，提交后由宿主发往主会话 */
.sub-session-reply {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border-top: 1px solid var(--ink-line);
}
.sub-session-reply-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  padding: 0 var(--ink-sp-2);
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-panel-raised);
  color: var(--ink-text);
  font-size: var(--ink-fs-xs);
}
.sub-session-reply-input:focus-visible {
  outline: 2px solid var(--ink-accent);
  outline-offset: -2px;
}
</style>
