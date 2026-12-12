import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { AiInteractionMode } from '@shared/types'

export const useAiModeStore = defineStore('aiMode', () => {
  const activeMode = ref<AiInteractionMode | null>(null)
  const taskId = ref<string | null>(null)
  const isRunning = computed(() => taskId.value !== null)
  /** 受理窗口也视为忙：activeMode 在 IPC 返回 taskId 前已经占用。 */
  const isBusy = computed(() => activeMode.value !== null)

  function activate(mode: AiInteractionMode, nextTaskId?: string) {
    if (activeMode.value && activeMode.value !== mode) return false
    if (nextTaskId && taskId.value && taskId.value !== nextTaskId) return false
    activeMode.value = mode
    if (nextTaskId) taskId.value = nextTaskId
    return true
  }

  function setTask(nextTaskId: string, mode?: AiInteractionMode): void {
    if (!activeMode.value || (mode && activeMode.value !== mode)) return
    if (taskId.value && taskId.value !== nextTaskId) return
    taskId.value = nextTaskId
  }

  function clear(mode?: AiInteractionMode, expectedTaskId?: string) {
    if (mode && activeMode.value !== mode) return
    // taskId 为空 = 仍在受理窗口（IPC 已返回但尚未 setTask，或该次请求在主进程侧被
    // 会话轮换/中止而不再登记）：定向清理必须放行，否则 activeMode 永久占位且
    // taskId 为 null 使任何定向 clear 都失配（界面上表现为「生成中」常驻、停止钮无效）。
    if (expectedTaskId && taskId.value !== null && taskId.value !== expectedTaskId) return
    taskId.value = null
    activeMode.value = null
  }

  return { activeMode, taskId, isRunning, isBusy, activate, setTask, clear }
})
