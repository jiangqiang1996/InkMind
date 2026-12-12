<template>
  <div class="ai-task-bar">
    <span class="ai-task-dot" aria-hidden="true" />
    <span class="ai-task-label">{{ label }}</span>
    <!-- 视觉进度直绑 progressText（不节流，短任务与首 5s 也即时上屏） -->
    <span v-if="progressText" class="ai-task-progress" aria-hidden="true">{{ progressText }}</span>
    <!-- 播报区独立于视觉进度：内容经节流后进区避免读屏刷屏，自身视觉隐藏（sr-only） -->
    <span aria-live="polite" class="ai-task-live">{{ announcedProgress }}</span>
    <button type="button" class="ai-task-abort" :disabled="abortInFlight" @click="handleAbort">{{ abortInFlight ? '中止中…' : '中止' }}</button>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { C } from '@shared/app-config'

const props = defineProps<{
  /** 运行中任务的归属标签（右侧对话 / 写作助手 / 批量生成） */
  label: string
  /** 全局任务进度文本（已输出字数 · 工具调用次数 · 当前工具） */
  progressText: string
}>()


const emit = defineEmits<{
  abort: []
}>()

// 中止在途门闩：点击后置 disabled，防止中止 IPC 在途期间重复派发（abort 幂等但重复点击无意义）；
// 组件在任务终态后被宿主 v-if="taskBarLabel" 卸载重挂即自然复位，同实例内任务标签切换（批量→对话）
// 经 label watch 复位兜底；终态事件丢失（IPC 异常）时由超时自动复位兜底，杜绝门闩永久卡死
/** 中止门闩自动复位超时（毫秒）：覆盖中止 IPC 的正常在途窗口，超时未终态即恢复按钮可用（真源 defaults/constants.json editor 段） */
const ABORT_LATCH_TIMEOUT_MS = C().editor.abortLatchTimeoutMs
const abortInFlight = ref(false)
let abortLatchTimer: ReturnType<typeof setTimeout> | null = null
function clearAbortLatchTimer() {
  if (abortLatchTimer !== null) {
    clearTimeout(abortLatchTimer)
    abortLatchTimer = null
  }
}
function handleAbort() {
  abortInFlight.value = true
  clearAbortLatchTimer()
  abortLatchTimer = setTimeout(() => {
    abortLatchTimer = null
    abortInFlight.value = false
  }, ABORT_LATCH_TIMEOUT_MS)
  emit('abort')
}
watch(() => props.label, () => {
  abortInFlight.value = false
  clearAbortLatchTimer()
})

// 进度文本高峰期逐秒更新，直接绑进 aria-live 会让读屏刷屏：
// 时间戳节流（trailing）仅驱动播报区 announcedProgress，卸载时清理定时器；
// 视觉进度在模板直绑 props.progressText，不经此节流（短任务全程未上屏的问题即源于此耦合）
const PROGRESS_ANNOUNCE_INTERVAL_MS = C().editor.progressAnnounceIntervalMs
const announcedProgress = ref(props.progressText)
let lastAnnounceAt = Date.now()
let announceTimer: ReturnType<typeof setTimeout> | null = null

watch(() => props.progressText, value => {
  const elapsed = Date.now() - lastAnnounceAt
  if (elapsed >= PROGRESS_ANNOUNCE_INTERVAL_MS) {
    lastAnnounceAt = Date.now()
    announcedProgress.value = value
    if (announceTimer) {
      clearTimeout(announceTimer)
      announceTimer = null
    }
  } else if (!announceTimer) {
    announceTimer = setTimeout(() => {
      announceTimer = null
      lastAnnounceAt = Date.now()
      announcedProgress.value = props.progressText
    }, PROGRESS_ANNOUNCE_INTERVAL_MS - elapsed)
  }
})

onBeforeUnmount(() => {
  if (announceTimer) clearTimeout(announceTimer)
  clearAbortLatchTimer()
})
</script>

<style scoped>
/* 非阻塞任务条：悬浮于编辑区顶部，不拦截下方编辑交互（指针事件仅条内生效） */
.ai-task-bar {
  position: absolute;
  /* 落在标签栏下方：任务条此前贴着 workspace-center 顶部，正好压住 FileTabs（标签与关闭按钮
     在任务运行期不可点）；预制标签栏高度后不再遮挡任何可交互表面 */
  top: calc(var(--ink-tabstrip-h) + var(--ink-sp-2));
  /* 居中改用 max-content 宽度 + margin auto：left:50%+translateX 会把收缩ToFit宽度钳到
     容器一半，内容稍宽即挤压 flex 子项导致标签/按钮逐字换行；max-width 兜底窄编辑区 */
  left: 0;
  right: 0;
  width: max-content;
  max-width: calc(100% - var(--ink-sp-4));
  margin-inline: auto;
  z-index: var(--ink-z-sticky);
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-1) var(--ink-sp-3);
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-pill);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-md);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
}
.ai-task-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ink-accent);
  animation: ai-task-pulse 1.2s ease-in-out infinite;
}
@keyframes ai-task-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.ai-task-label { font-weight: 600; color: var(--ink-text); white-space: nowrap; flex: none; }
/* 视觉进度块为可收缩 flex 子项（min-width:0 放行压缩），块级化使 ellipsis 在窄区生效 */
.ai-task-progress { display: block; min-width: 0; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 播报区仅供读屏（sr-only）：脱离文档流且不裁剪自身文本，保证节流后的完整播报 */
.ai-task-live {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
.ai-task-abort {
  flex: none;
  white-space: nowrap;
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-pill);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-xs);
}
.ai-task-abort:hover { color: var(--ink-accent); border-color: var(--ink-accent-line); }
.ai-task-abort:disabled { cursor: default; opacity: 0.6; }
</style>
