<template>
  <!-- 本轮运行指示（对齐 DeepSeek Harness RunningStatus.tsx）：
       时钟自持于本组件，父消息列表不再因每秒跳秒整体重渲染；
       分隔线位于状态行上方 4px 偏移内，显隐不改变行高；
       holding：轮次停止运行但尚未收口时保留占位，不显示不播报。
       唯一有意差异：运行文案为「思考中」而非 harness 的「深度求索中」。 -->
  <div
    class="turn-status"
    data-chat-running
    :data-holding="holding || undefined"
    :aria-hidden="holding || undefined"
  >
    <span v-if="!holding" class="visually-hidden" role="status" aria-live="polite" aria-atomic="true">思考中</span>
    <span class="turn-status-divider" :data-visible="divider || undefined" aria-hidden="true" />
    <span class="turn-status-content">
      <span class="turn-status-icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" fill="none" width="100%" height="100%">
          <path d="M8.844 13.742C8.967 12.328 8.45 10.4 8.45 9.65C8.45 8.94 8.88 8.43 9.6 8.43C11.285 8.43 12.106 8.281 12.685 8.104C13.71 7.791 14.585 6.768 15.055 5.945C15.137 5.803 14.99 5.641 14.829 5.671C13.829 5.86 12.828 5.376 11.827 4.978C10.659 4.514 9.491 4.707 8.935 4.876C8.805 4.915 8.658 4.819 8.636 4.686C8.468 3.643 7.405 2.615 5.498 2.238C4.54 2.048 3.748 1.574 3.347 1.202C3.252 1.113 3.088 1.125 3.03 1.242C2.628 2.059 2.168 3.82 5.248 6.115C5.82 6.494 6.31 6.785 6.574 7.637C6.72 8.104 6.157 9.168 6.061 9.368C5.157 11.27 5.089 12.19 4.926 13.742" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
      <span class="turn-status-text text-shimmer">{{ label }}</span>
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { formatRunDuration } from '../../utils/chat-cards'

const props = withDefaults(defineProps<{
  /** 本轮开始时间；缺省时只显示静态「思考中」，不分配时钟 */
  startTime?: number | null
  /** 客户端观察不到会话时冻结时长（Harness RunningStatus.paused） */
  paused?: boolean
  /** 轮次已停止运行但尚未收口：保留占位、不显示不播报（Harness RunningStatus.holding） */
  holding?: boolean
  /** 状态行上方的分隔线：上一可见行为产出而非用户输入时显示 */
  divider?: boolean
}>(), { startTime: null, paused: false, holding: false, divider: false })

/** 整秒刷新的当前时刻：仅驱动本组件的耗时文案 */
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

function stopClock(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

// 开始时间变化/暂停/占位即重建时钟：暂停与占位期间不保留定时器（对齐 harness 测试口径）
watch(
  () => [props.startTime, props.paused, props.holding] as const,
  ([startTime, paused, holding]) => {
    stopClock()
    if (startTime === null || startTime === undefined || paused || holding) return
    now.value = Date.now()
    timer = setInterval(() => { now.value = Date.now() }, 1000)
  },
  { immediate: true },
)
onUnmounted(stopClock)

const label = computed(() => {
  if (props.startTime === null || props.startTime === undefined) return '思考中'
  // 最小 1 秒：首帧与本地时钟回拨时不显示 0 秒或负数
  return `思考中，用时 ${formatRunDuration(Math.max(1000, now.value - props.startTime))} ···`
})
</script>
